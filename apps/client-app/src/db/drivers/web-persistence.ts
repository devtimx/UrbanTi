const IDB_NAME = 'urbanti-local';
const IDB_VERSION = 1;
const STORE_NAME = 'sqlite-snapshots';
const SNAPSHOT_KEY = 'urbanti.sqlite';

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available in this environment'));
      return;
    }
    const request = indexedDB.open(IDB_NAME, IDB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
  });
}

export async function loadPersistedSqlite(): Promise<Uint8Array | null> {
  try {
    const database = await openDatabase();
    try {
      return await new Promise<Uint8Array | null>((resolve, reject) => {
        const tx = database.transaction(STORE_NAME, 'readonly');
        const request = tx.objectStore(STORE_NAME).get(SNAPSHOT_KEY);
        request.onsuccess = () => {
          const value: unknown = request.result;
          resolve(value instanceof Uint8Array ? value : value instanceof ArrayBuffer ? new Uint8Array(value) : null);
        };
        request.onerror = () => reject(request.error ?? new Error('Failed to read SQLite snapshot'));
      });
    } finally {
      database.close();
    }
  } catch {
    // Private browsing or missing IndexedDB: fall back to in-memory SQLite.
    return null;
  }
}

export async function persistSqliteSnapshot(bytes: Uint8Array): Promise<void> {
  try {
    const database = await openDatabase();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = database.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(bytes, SNAPSHOT_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Failed to persist SQLite snapshot'));
        tx.onabort = () => reject(tx.error ?? new Error('SQLite snapshot transaction aborted'));
      });
    } finally {
      database.close();
    }
  } catch {
    // Persistence is best-effort on Web; the in-memory database keeps working.
  }
}
