import { TICKET_STATUSES } from '@urbanti/shared-domain';
import { z } from 'zod';

export const SYNC_STATE_VERSION = 1 as const;
export const SYNC_STATE_KEY_PREFIX = 'urbanti.sync-state.v1';

export interface SyncStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function createMemorySyncStorage(): SyncStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

function defaultSyncStorage(): SyncStorage {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // Fall back to an in-memory state when storage access is blocked.
  }
  return createMemorySyncStorage();
}

export function syncStateStorageKey(tenantId: string, terminalId: string): string {
  return `${SYNC_STATE_KEY_PREFIX}.${tenantId}.${terminalId}`;
}

const isoDateTime = z
  .string()
  .min(1)
  .refine((value) => Number.isFinite(Date.parse(value)), 'Expected an ISO-8601 timestamp');

export const syncCursorSchema = z
  .object({
    updatedAt: isoDateTime,
    id: z.string().min(1),
  })
  .strict();
export type SyncCursor = z.infer<typeof syncCursorSchema>;

const syncReceiptSchema = z
  .object({
    ticketId: z.string().min(1),
    folio: z.string().min(1),
    replayed: z.boolean(),
    status: z.enum(TICKET_STATUSES),
    seatNumber: z.number().int(),
    updatedAt: isoDateTime,
    syncedAt: isoDateTime,
  })
  .strict();
export type SyncReceipt = z.infer<typeof syncReceiptSchema>;

export const pendingMutationSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('BOARDED'),
      ticketId: z.string().min(1),
      baseUpdatedAt: isoDateTime,
      boardedAt: isoDateTime,
      queuedAt: isoDateTime,
    })
    .strict(),
  z
    .object({
      kind: z.literal('CANCELLED'),
      ticketId: z.string().min(1),
      baseUpdatedAt: isoDateTime,
      queuedAt: isoDateTime,
    })
    .strict(),
]);
export type PendingMutation = z.infer<typeof pendingMutationSchema>;

const blockedUploadSchema = z
  .object({
    ticketId: z.string().min(1),
    folio: z.string().nullable(),
    code: z.string().min(1),
    detail: z.string(),
    httpStatus: z.number().int().nullable(),
    at: isoDateTime,
  })
  .strict();
export type BlockedUpload = z.infer<typeof blockedUploadSchema>;

const conflictNoticeSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(['REASSIGNED', 'REQUIRES_REASSIGNMENT', 'UPLOAD_BLOCKED', 'MUTATION_REJECTED']),
    ticketId: z.string().min(1),
    relatedTicketId: z.string().nullable(),
    message: z.string().min(1),
    at: isoDateTime,
  })
  .strict();
export type ConflictNotice = z.infer<typeof conflictNoticeSchema>;

export const syncStateSchema = z
  .object({
    version: z.literal(SYNC_STATE_VERSION),
    receipts: z.record(z.string(), syncReceiptSchema),
    pendingMutations: z.array(pendingMutationSchema),
    blockedUploads: z.record(z.string(), blockedUploadSchema),
    cursor: syncCursorSchema.nullable(),
    lastSyncedAt: isoDateTime.nullable(),
    lastAttemptAt: isoDateTime.nullable(),
    lastError: z.string().nullable(),
    conflictNotices: z.array(conflictNoticeSchema),
  })
  .strict();
export type SyncState = z.infer<typeof syncStateSchema>;

export function createEmptySyncState(): SyncState {
  return {
    version: SYNC_STATE_VERSION,
    receipts: {},
    pendingMutations: [],
    blockedUploads: {},
    cursor: null,
    lastSyncedAt: null,
    lastAttemptAt: null,
    lastError: null,
    conflictNotices: [],
  };
}

export function parseSyncState(raw: string | null): SyncState {
  if (!raw) return createEmptySyncState();
  try {
    const parsed = syncStateSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : createEmptySyncState();
  } catch {
    return createEmptySyncState();
  }
}

export function loadSyncState(storage: SyncStorage, tenantId: string, terminalId: string): SyncState {
  try {
    return parseSyncState(storage.getItem(syncStateStorageKey(tenantId, terminalId)));
  } catch {
    return createEmptySyncState();
  }
}

export function saveSyncState(
  storage: SyncStorage,
  tenantId: string,
  terminalId: string,
  state: SyncState,
): void {
  try {
    storage.setItem(syncStateStorageKey(tenantId, terminalId), JSON.stringify(state));
  } catch {
    // Sync state persistence is best-effort; the in-memory copy keeps working.
  }
}

export function resolveSyncStorage(storage?: SyncStorage | null): SyncStorage {
  return storage ?? defaultSyncStorage();
}
