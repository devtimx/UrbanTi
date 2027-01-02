import { eq } from 'drizzle-orm';
import {
  AuthenticateWithPinUseCase,
  CloseCashShiftUseCase,
  DispatchTripUseCase,
  GetCashShiftReportUseCase,
  MarkCashShiftBackupUseCase,
  OpenCashShiftUseCase,
  SellTicketUseCase,
  type Clock,
  type PinHasher,
  type QrTokenSigner,
} from '@urbanti/shared-domain';
import { BackupService } from '@/backup/backup-service';
import { createBackupPlatform, type BackupPlatform } from '@/backup/platform-backup';
import type { RestorePointStore } from '@/backup/restore-point-store';
import type { AppDatabase } from '@/db/client';
import { createDrizzleClient } from '@/db/client';
import type { SqliteExecutor } from '@/db/executor';
import { runSqliteMigrations } from '@/db/migrations';
import { tenants } from '@/db/schema/sqlite';
import { SEED_TENANT_ID, seedDatabase } from '@/db/seed';
import { DrizzleUnitOfWork } from '@/db/unit-of-work';
import { systemClock } from '@/infra/clock';
import { SimpleEventBus } from '@/infra/event-bus';
import { createWebCryptoPinHasher } from '@/infra/pin-pbkdf2';
import { createWebCryptoQrSigner, getOrCreateLocalQrSecret } from '@/infra/qr-crypto';
import { FALLBACK_TERMINAL_ID, getOrCreateTerminalId } from '@/infra/terminal';
import { createIdGenerator } from '@/infra/uuidv7';
import { SyncApiClient, resolveApiBaseUrl } from '@/sync/api-client';
import { CloudSessionManager, type CloudSessionStorage } from '@/sync/cloud-session';
import { SyncEngine } from '@/sync/sync-engine';
import type { SyncStorage } from '@/sync/sync-state';

export const DEFAULT_TENANT_ID = SEED_TENANT_ID;
export const DEFAULT_TERMINAL_ID = FALLBACK_TERMINAL_ID;

export interface CoreServiceOptions {
  qrSigner?: QrTokenSigner;
  clock?: Clock;
  terminalId?: string;
  pinHasher?: PinHasher;
  tenantId?: string;
  syncApi?: SyncApiClient;
  cloudStorage?: CloudSessionStorage | null;
  syncStorage?: SyncStorage | null;
  syncPollIntervalMs?: number;
  restorePointStore?: RestorePointStore | null;
  backupPlatform?: BackupPlatform;
}

export interface ConnectCloudSessionInput {
  userId: string;
  pin: string;
}

export interface CoreServices {
  executor: SqliteExecutor;
  db: AppDatabase;
  uow: DrizzleUnitOfWork;
  events: SimpleEventBus;
  qrSigner: QrTokenSigner;
  tenantId: string;
  terminalId: string;
  pinHasher: PinHasher;
  authenticateWithPin: AuthenticateWithPinUseCase;
  sellTicket: SellTicketUseCase;
  openCashShift: OpenCashShiftUseCase;
  closeCashShift: CloseCashShiftUseCase;
  getCashShiftReport: GetCashShiftReportUseCase;
  markCashShiftBackup: MarkCashShiftBackupUseCase;
  dispatchTrip: DispatchTripUseCase;
  syncApi: SyncApiClient;
  cloudSession: CloudSessionManager;
  syncEngine: SyncEngine;
  backup: BackupService;
  backupPlatform: BackupPlatform;
  /** Best-effort cloud login after local PIN login; never blocks offline operation. */
  connectCloudSession(input: ConnectCloudSessionInput): Promise<void>;
  disconnectCloudSession(): Promise<void>;
  /** Resumes background sync for a restored local session on app boot. */
  resumeSync(): Promise<void>;
}

/**
 * Composition root shared by Tauri desktop/mobile and the Web PWA. The only
 * platform-specific seam is the SqliteExecutor implementation.
 */
export function createCoreServices(executor: SqliteExecutor, options: CoreServiceOptions = {}): CoreServices {
  const db = createDrizzleClient(executor);
  const uow = new DrizzleUnitOfWork(db, executor);
  const clock = options.clock ?? systemClock;
  const ids = createIdGenerator(() => clock.now());
  const events = new SimpleEventBus();
  const qrSigner = options.qrSigner ?? createWebCryptoQrSigner(getOrCreateLocalQrSecret());
  const terminalId = options.terminalId ?? getOrCreateTerminalId();
  const tenantId = options.tenantId ?? DEFAULT_TENANT_ID;
  const pinHasher = options.pinHasher ?? createWebCryptoPinHasher();
  const cashShiftDeps = { uow, clock, ids, events };
  const saleDeps = { uow, clock, ids, qrSigner, events };

  const syncApi =
    options.syncApi ??
    new SyncApiClient({
      baseUrl: resolveApiBaseUrl(null),
      branchApiKey: resolveDefaultBranchApiKey(),
    });
  let syncEngineRef: SyncEngine | null = null;
  const cloudSession = new CloudSessionManager({
    api: syncApi,
    storage: options.cloudStorage ?? undefined,
    now: () => clock.now().getTime(),
    onExpired: () => {
      void syncEngineRef?.notifySessionChanged();
    },
    onChanged: () => {
      void syncEngineRef?.notifySessionChanged();
    },
  });
  const syncEngine = new SyncEngine({
    db,
    clock,
    tenantId,
    terminalId,
    api: syncApi,
    session: cloudSession,
    storage: options.syncStorage,
    pollIntervalMs: options.syncPollIntervalMs,
  });
  syncEngineRef = syncEngine;

  const backupPlatform = options.backupPlatform ?? createBackupPlatform();
  const backup = new BackupService({
    executor,
    uow,
    clock,
    ids,
    pinHasher,
    tenantId,
    terminalId,
    restorePointStore: options.restorePointStore,
    onDatabaseReplaced: async () => {
      await syncEngine.resetState();
    },
  });

  async function applyTenantEndpoint(): Promise<void> {
    const rows = await db
      .select({ syncEndpointUrl: tenants.syncEndpointUrl })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);
    const endpoint = rows[0]?.syncEndpointUrl ?? null;
    if (endpoint && endpoint.trim().length > 0) {
      syncApi.setBaseUrl(endpoint.trim());
    }
  }

  async function connectCloudSession(input: ConnectCloudSessionInput): Promise<void> {
    try {
      await applyTenantEndpoint();
      await cloudSession.login({
        tenantId,
        userId: input.userId,
        pin: input.pin,
        terminalId,
      });
      syncEngine.start();
      await syncEngine.refreshSnapshot();
    } catch {
      // Offline terminals and roles without cloud access keep selling locally.
      await syncEngine.notifySessionChanged();
    }
  }

  async function disconnectCloudSession(): Promise<void> {
    syncEngine.stop();
    try {
      await cloudSession.logout();
    } catch {
      // Logout already cleared local credentials; remote revocation is best-effort.
    }
    await syncEngine.notifySessionChanged();
  }

  async function resumeSync(): Promise<void> {
    try {
      await applyTenantEndpoint();
    } catch {
      // An invalid configured endpoint leaves the last safe base URL in place.
    }
    const info = cloudSession.getInfo();
    if (info.authenticated) {
      if (info.tenantId !== tenantId || info.terminalId !== terminalId || info.expired) {
        try {
          await cloudSession.logout();
        } catch {
          // Local credentials were cleared regardless of remote revocation.
        }
      } else {
        syncEngine.start();
      }
    }
    await syncEngine.notifySessionChanged();
  }

  return {
    executor,
    db,
    uow,
    events,
    qrSigner,
    tenantId,
    terminalId,
    pinHasher,
    authenticateWithPin: new AuthenticateWithPinUseCase({ uow, clock, ids, pinHasher }),
    sellTicket: new SellTicketUseCase(saleDeps),
    openCashShift: new OpenCashShiftUseCase(cashShiftDeps),
    closeCashShift: new CloseCashShiftUseCase(cashShiftDeps),
    getCashShiftReport: new GetCashShiftReportUseCase({ uow }),
    markCashShiftBackup: new MarkCashShiftBackupUseCase({ uow, clock, ids }),
    dispatchTrip: new DispatchTripUseCase(cashShiftDeps),
    syncApi,
    cloudSession,
    syncEngine,
    backup,
    backupPlatform,
    connectCloudSession,
    disconnectCloudSession,
    resumeSync,
  };
}

export const BRANCH_API_KEY_STORAGE_KEY = 'urbanti.branch-api-key.v1';

function resolveDefaultBranchApiKey(): string | undefined {
  const fromEnv = import.meta.env?.VITE_BRANCH_API_KEY;
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) return fromEnv.trim();
  try {
    const stored =
      typeof localStorage !== 'undefined' ? localStorage.getItem(BRANCH_API_KEY_STORAGE_KEY) : null;
    return stored && stored.trim().length > 0 ? stored.trim() : undefined;
  } catch {
    return undefined;
  }
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * Picks the local persistence driver for the current platform:
 * - Tauri (Desktop/Mobile): native SQLite file urbanti.sqlite via plugin-sql.
 * - Web PWA: SQLite Wasm with snapshots persisted to IndexedDB.
 */
export async function createBrowserExecutor(): Promise<SqliteExecutor> {
  if (isTauriRuntime()) {
    const { TauriSqliteExecutor } = await import('@/db/drivers/tauri-sqlite');
    return TauriSqliteExecutor.create('sqlite:urbanti.sqlite');
  }
  const [{ SqlJsExecutor }, { loadPersistedSqlite, persistSqliteSnapshot }] = await Promise.all([
    import('@/db/drivers/sqljs'),
    import('@/db/drivers/web-persistence'),
  ]);
  const data = await loadPersistedSqlite();
  return SqlJsExecutor.create({ data, onChange: persistSqliteSnapshot });
}

export interface BootstrapResult extends CoreServices {
  seeded: boolean;
}

/** Opens local storage, applies pending migrations, seeds first-run catalog and wires use cases. */
export async function bootstrapApp(
  options: CoreServiceOptions & { executor?: SqliteExecutor } = {},
): Promise<BootstrapResult> {
  const executor = options.executor ?? (await createBrowserExecutor());
  const clock = options.clock ?? systemClock;
  await runSqliteMigrations(executor);
  const db = createDrizzleClient(executor);
  const seeded = await seedDatabase(executor, db, { now: clock.now() });
  const core = createCoreServices(executor, {
    clock,
    qrSigner: options.qrSigner,
    terminalId: options.terminalId,
    pinHasher: options.pinHasher,
    tenantId: options.tenantId,
    syncApi: options.syncApi,
    cloudStorage: options.cloudStorage,
    syncStorage: options.syncStorage,
    syncPollIntervalMs: options.syncPollIntervalMs,
    restorePointStore: options.restorePointStore,
    backupPlatform: options.backupPlatform,
  });
  return { ...core, seeded };
}
