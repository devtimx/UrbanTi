use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager};

const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";
const MAX_SNAPSHOT_BYTES: u64 = 512 * 1024 * 1024;
const DATABASE_FILE_NAME: &str = "urbanti.sqlite";

static UNIQUE_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Error messages returned over IPC stay generic and never leak filesystem paths.
fn now_parts() -> (u64, u64) {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => (duration.as_secs(), u64::from(duration.subsec_nanos())),
        Err(_) => (0, 0),
    }
}

fn unique_suffix() -> String {
    let (secs, nanos) = now_parts();
    let seq = UNIQUE_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{secs}-{nanos}-{seq}")
}

fn validate_snapshot_bytes(bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() {
        return Err("El archivo de respaldo esta vacio".to_owned());
    }
    if bytes.len() as u64 > MAX_SNAPSHOT_BYTES {
        return Err("El archivo de respaldo excede el tamano maximo permitido".to_owned());
    }
    if bytes.len() < SQLITE_HEADER.len() || &bytes[..SQLITE_HEADER.len()] != SQLITE_HEADER {
        return Err("El archivo no es una base SQLite valida".to_owned());
    }
    Ok(())
}

fn snapshot_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|_| "No se pudo resolver el directorio de respaldos".to_owned())?;
    let dir = cache.join("backups").join("snapshots");
    fs::create_dir_all(&dir).map_err(|_| "No se pudo preparar el directorio de respaldos".to_owned())?;
    Ok(dir)
}

fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|_| "No se pudo resolver el directorio de la base local".to_owned())?;
    fs::create_dir_all(&dir).map_err(|_| "No se pudo preparar el directorio de la base local".to_owned())?;
    Ok(dir)
}

fn write_restore_file(config_dir: &Path, bytes: &[u8]) -> Result<(), String> {
    validate_snapshot_bytes(bytes)?;
    fs::create_dir_all(config_dir)
        .map_err(|_| "No se pudo preparar el directorio de la base local".to_owned())?;

    let target = config_dir.join(DATABASE_FILE_NAME);
    let temp = config_dir.join(format!("urbanti.restore-{}.tmp", unique_suffix()));
    let legacy = config_dir.join("urbanti.restore-previous.sqlite");

    let write_result = (|| -> Result<(), String> {
        let mut file = File::create(&temp).map_err(|_| "No se pudo escribir la base restaurada".to_owned())?;
        file.write_all(bytes)
            .map_err(|_| "No se pudo escribir la base restaurada".to_owned())?;
        file.sync_all()
            .map_err(|_| "No se pudo sincronizar la base restaurada".to_owned())?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }

    if legacy.exists() {
        let _ = fs::remove_file(&legacy);
    }
    let had_target = target.exists();
    if had_target {
        if fs::rename(&target, &legacy).is_err() {
            let _ = fs::remove_file(&temp);
            return Err("No se pudo preparar el reemplazo de la base local".to_owned());
        }
    }

    // Remove stale SQLite sidecars left by the previous handle before swapping.
    for suffix in ["-wal", "-shm", "-journal"] {
        let _ = fs::remove_file(config_dir.join(format!("{DATABASE_FILE_NAME}{suffix}")));
    }

    if fs::rename(&temp, &target).is_err() {
        let _ = fs::remove_file(&temp);
        if had_target {
            let _ = fs::rename(&legacy, &target);
        }
        return Err("No se pudo reemplazar la base local".to_owned());
    }

    if had_target {
        let _ = fs::remove_file(&legacy);
    }
    Ok(())
}

/// Reserves a unique temporary path under the app cache where SQLite can
/// `VACUUM INTO` a hot snapshot without touching the live database.
#[tauri::command]
pub async fn prepare_snapshot_path(app: AppHandle) -> Result<String, String> {
    let dir = snapshot_dir(&app)?;
    let path = dir.join(format!("urbanti-snapshot-{}.sqlite", unique_suffix()));
    Ok(path.to_string_lossy().into_owned())
}

/// Reads a snapshot previously created inside the app-managed snapshot
/// directory, enforces path containment and SQLite header, and deletes the
/// temporary SQLite copy after reading.
#[tauri::command]
pub async fn read_database_snapshot(app: AppHandle, path: String) -> Result<Vec<u8>, String> {
    let dir = snapshot_dir(&app)?;
    let canonical_dir = fs::canonicalize(&dir)
        .map_err(|_| "No se pudo resolver el directorio de respaldos".to_owned())?;
    let canonical_file =
        fs::canonicalize(&path).map_err(|_| "No se pudo leer el snapshot de la base local".to_owned())?;
    if !canonical_file.starts_with(&canonical_dir) || !canonical_file.is_file() {
        return Err("La ruta del snapshot no esta permitida".to_owned());
    }

    let metadata = fs::metadata(&canonical_file)
        .map_err(|_| "No se pudo leer el snapshot de la base local".to_owned())?;
    if metadata.len() == 0 || metadata.len() > MAX_SNAPSHOT_BYTES {
        return Err("El snapshot de la base local tiene un tamano invalido".to_owned());
    }
    let bytes = fs::read(&canonical_file)
        .map_err(|_| "No se pudo leer el snapshot de la base local".to_owned())?;
    let _ = fs::remove_file(&canonical_file);
    validate_snapshot_bytes(&bytes)?;
    Ok(bytes)
}

/// Replaces the closed `urbanti.sqlite` with a validated backup. The caller
/// closes `tauri-plugin-sql` before invoking and reopens it afterwards.
#[tauri::command]
pub async fn replace_local_database(app: AppHandle, bytes: Vec<u8>) -> Result<(), String> {
    validate_snapshot_bytes(&bytes)?;
    let dir = config_dir(&app)?;
    write_restore_file(&dir, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("urbanti-rust-test-{label}-{}", unique_suffix()));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn rejects_empty_or_non_sqlite_payloads() {
        assert!(validate_snapshot_bytes(&[]).is_err());
        assert!(validate_snapshot_bytes(b"not a database").is_err());
        assert!(validate_snapshot_bytes(b"SQLite format 3\0").is_ok());
    }

    #[test]
    fn replaces_database_and_clears_sidecars() {
        let dir = temp_dir("replace");
        let target = dir.join(DATABASE_FILE_NAME);
        fs::write(&target, b"old-database").expect("seed old database");
        fs::write(dir.join("urbanti.sqlite-wal"), b"old-wal").expect("seed wal");
        fs::write(dir.join("urbanti.sqlite-shm"), b"old-shm").expect("seed shm");

        let restored = b"SQLite format 3\0restored-bytes";
        write_restore_file(&dir, restored).expect("replace succeeds");

        assert_eq!(fs::read(&target).expect("read target"), restored);
        assert!(!dir.join("urbanti.sqlite-wal").exists());
        assert!(!dir.join("urbanti.sqlite-shm").exists());
        assert!(!dir.join("urbanti.restore-previous.sqlite").exists());

        let leftovers: Vec<_> = fs::read_dir(&dir)
            .expect("list dir")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains("restore-"))
            .collect();
        assert!(leftovers.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_invalid_bytes_without_touching_existing_database() {
        let dir = temp_dir("reject");
        let target = dir.join(DATABASE_FILE_NAME);
        fs::write(&target, b"keep-me").expect("seed database");
        assert!(write_restore_file(&dir, b"bad-bytes").is_err());
        assert_eq!(fs::read(&target).expect("read target"), b"keep-me");
        let _ = fs::remove_dir_all(&dir);
    }
}
