mod backup;
mod printer;

/// Application entry point shared by desktop and mobile targets. Local SQLite
/// access goes through `tauri-plugin-sql`; RAW ESC/POS printing through the
/// validated `print_escpos` command; backup/restore through snapshots confined
/// to app data directories.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_sql::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![
            printer::print_escpos,
            backup::prepare_snapshot_path,
            backup::read_database_snapshot,
            backup::replace_local_database
        ])
        .run(tauri::generate_context!())
        .expect("error while running UrbanTi");
}
