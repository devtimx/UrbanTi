import type { BackupMetadata, BackupSource } from './backup-format';

export interface RestorePointEntry {
  id: string;
  tenantId: string;
  fileName: string;
  createdAt: string;
  source: BackupSource;
  metadata: BackupMetadata;
  archive: Uint8Array;
}

export interface RestorePointStore {
  put(entry: RestorePointEntry): Promise<void>;
  list(tenantId: string): Promise<RestorePointEntry[]>;
  get(id: string): Promise<RestorePointEntry | null>;
  remove(id: string): Promise<void>;
}

const RESTORE_DB_NAME = 'urbanti-backups';
const RESTORE_DB_VERSION = 1;
const RESTORE_STORE_NAME = 'restore-points';
/** Maximum PRE_RESTORE points kept per tenant; oldest points are pruned first. */
export const MAX_RESTORE_POINTS_PER_TENANT = 5;

function compareNewestFirst(a: RestorePointEntry, b: RestorePointEntry): number {
  const byDate = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  if (byDate !== 0) return byDate;
  // UUIDv7 ids are time-ordered, so this is a deterministic secondary key.
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

function cloneEntry(entry: RestorePointEntry): RestorePointEntry {
  return { ...entry, metadata: { ...entry.metadata }, archive: entry.archive.slice() };
}

/**
 * Keeps at most `keep` restore points for a tenant. Returns the removed ids.
 * Used after saving a new PRE_RESTORE point so backups cannot grow unbounded
 * in IndexedDB and old recovery points are rotated out predictably.
 */
export async function pruneRestorePoints(
  store: RestorePointStore,
  tenantId: string,
  keep: number = MAX_RESTORE_POINTS_PER_TENANT,
): Promise<string[]> {
  const safeKeep = Math.max(1, Math.floor(keep));
  const entries = await store.list(tenantId);
  const stale = entries.slice(safeKeep);
  for (const entry of stale) {
    await store.remove(entry.id);
  }
  return stale.map((entry) => entry.id);
}

export function createMemoryRestorePointStore(): RestorePointStore {
  const entries = new Map<string, RestorePointEntry>();
  return {
    async put(entry) {
      entries.set(entry.id, cloneEntry(entry));
    },
    async list(tenantId) {
      return [...entries.values()]
        .filter((entry) => entry.tenantId === tenantId)
        .sort(compareNewestFirst)
        .map(cloneEntry);
    },
    async get(id) {
      const entry = entries.get(id);
      return entry ? cloneEntry(entry) : null;
    },
    async remove(id) {
      entries.delete(id);
    },
  };
}

function openRestoreDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available in this environment'));
      return;
    }
    const request = indexedDB.open(RESTORE_DB_NAME, RESTORE_DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(RESTORE_STORE_NAME)) {
        database.createObjectStore(RESTORE_STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open restore point store'));
  });
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function createIndexedDbStore(fallback: RestorePointStore): RestorePointStore {
  async function withStore<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => Promise<T>): Promise<T> {
    const db = await openRestoreDatabase();
    try {
      const tx = db.transaction(RESTORE_STORE_NAME, mode);
      const store = tx.objectStore(RESTORE_STORE_NAME);
      const result = await work(store);
      await transactionDone(tx);
      return result;
    } finally {
      db.close();
    }
  }

  return {
    async put(entry) {
      try {
        await withStore('readwrite', async (store) => {
          await requestToPromise(store.put(cloneEntry(entry)));
        });
      } catch {
        await fallback.put(entry);
      }
    },
    async list(tenantId) {
      try {
        const entries = await withStore('readonly', (store) => requestToPromise(store.getAll() as IDBRequest<RestorePointEntry[]>));
        return entries
          .filter((entry) => entry.tenantId === tenantId)
          .sort(compareNewestFirst)
          .map(cloneEntry);
      } catch {
        return fallback.list(tenantId);
      }
    },
    async get(id) {
      try {
        const entry = await withStore('readonly', (store) =>
          requestToPromise(store.get(id) as IDBRequest<RestorePointEntry | undefined>),
        );
        return entry ? cloneEntry(entry) : null;
      } catch {
        return fallback.get(id);
      }
    },
    async remove(id) {
      try {
        await withStore('readwrite', async (store) => {
          await requestToPromise(store.delete(id));
        });
      } catch {
        await fallback.remove(id);
      }
    },
  };
}

/** Uses IndexedDB in browsers/Tauri webviews and falls back to memory in Node/tests. */
export function resolveRestorePointStore(store?: RestorePointStore | null): RestorePointStore {
  if (store) return store;
  const memory = createMemoryRestorePointStore();
  if (typeof indexedDB === 'undefined') return memory;
  return createIndexedDbStore(memory);
}
