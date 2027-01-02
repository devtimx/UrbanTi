import { BACKUP_FILE_EXTENSION, BackupError } from './backup-format';

export interface SaveArchiveResult {
  saved: boolean;
  fileName: string;
  /** Chosen destination (USB/local/external disk) or null when cancelled/unsupported. */
  location: string | null;
}

export interface OpenedArchive {
  fileName: string;
  bytes: Uint8Array;
}

export interface BackupPlatform {
  saveArchive(input: { fileName: string; archive: Uint8Array }): Promise<SaveArchiveResult>;
  openArchive(): Promise<OpenedArchive | null>;
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || `respaldo.${BACKUP_FILE_EXTENSION}`;
}

const ARCHIVE_FILTER = [{ name: 'Respaldo UrbanTi', extensions: [BACKUP_FILE_EXTENSION] }];

async function saveWithTauri(fileName: string, archive: Uint8Array): Promise<SaveArchiveResult> {
  const [{ save }, { writeFile }] = await Promise.all([
    import('@tauri-apps/plugin-dialog'),
    import('@tauri-apps/plugin-fs'),
  ]);
  const selected = await save({ defaultPath: fileName, filters: ARCHIVE_FILTER });
  if (!selected) {
    return { saved: false, fileName, location: null };
  }
  await writeFile(selected, archive);
  return { saved: true, fileName: baseName(selected), location: selected };
}

async function openWithTauri(): Promise<OpenedArchive | null> {
  const [{ open }, { readFile }] = await Promise.all([
    import('@tauri-apps/plugin-dialog'),
    import('@tauri-apps/plugin-fs'),
  ]);
  const selected = await open({ multiple: false, directory: false, filters: ARCHIVE_FILTER });
  const path = Array.isArray(selected) ? selected[0] : selected;
  if (!path) return null;
  const bytes = await readFile(path);
  return { fileName: baseName(path), bytes: new Uint8Array(bytes) };
}

function saveWithBrowser(fileName: string, archive: Uint8Array): SaveArchiveResult {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    throw new BackupError('PLATFORM_UNAVAILABLE', 'El selector de archivos no está disponible en esta plataforma.');
  }
  const blob = new Blob([archive as unknown as BlobPart], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  return { saved: true, fileName, location: fileName };
}

function openWithBrowser(): Promise<OpenedArchive | null> {
  if (typeof document === 'undefined') {
    return Promise.reject(
      new BackupError('PLATFORM_UNAVAILABLE', 'El selector de archivos no está disponible en esta plataforma.'),
    );
  }
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = `.${BACKUP_FILE_EXTENSION},application/octet-stream`;
    input.style.display = 'none';

    let settled = false;
    const cleanup = () => {
      input.remove();
    };
    const finish = (value: OpenedArchive | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) {
        finish(null);
        return;
      }
      file
        .arrayBuffer()
        .then((buffer) => finish({ fileName: file.name, bytes: new Uint8Array(buffer) }))
        .catch(() => fail(new BackupError('READ_FAILED', 'No se pudo leer el archivo de respaldo seleccionado.')));
    });
    input.addEventListener('cancel', () => finish(null));

    document.body.appendChild(input);
    input.click();
  });
}

/**
 * Platform file picker facade: native save/open dialogs on Tauri desktop and
 * mobile, browser download/file-input on the Web PWA.
 */
export function createBackupPlatform(): BackupPlatform {
  return {
    async saveArchive({ fileName, archive }) {
      if (isTauriRuntime()) return saveWithTauri(fileName, archive);
      return saveWithBrowser(fileName, archive);
    },
    async openArchive() {
      if (isTauriRuntime()) return openWithTauri();
      return openWithBrowser();
    },
  };
}
