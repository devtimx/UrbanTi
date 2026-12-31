import {
  CloseCashShiftUseCase,
  DispatchTripUseCase,
  GetCashShiftReportUseCase,
  OpenCashShiftUseCase,
  SellTicketUseCase,
  type Clock,
  type QrTokenSigner,
} from '@urbanti/shared-domain';
import type { AppDatabase } from '@/db/client';
import { createDrizzleClient } from '@/db/client';
import type { SqliteExecutor } from '@/db/executor';
import { runSqliteMigrations } from '@/db/migrations';
import { SEED_TENANT_ID, seedDatabase } from '@/db/seed';
import { DrizzleUnitOfWork } from '@/db/unit-of-work';
import { systemClock } from '@/infra/clock';
import { SimpleEventBus } from '@/infra/event-bus';
import { createWebCryptoQrSigner, getOrCreateLocalQrSecret } from '@/infra/qr-crypto';
import { createIdGenerator } from '@/infra/uuidv7';

export const DEFAULT_TENANT_ID = SEED_TENANT_ID;
export const DEFAULT_TERMINAL_ID = 'CAJA-01';

export interface CoreServices {
  executor: SqliteExecutor;
  db: AppDatabase;
  uow: DrizzleUnitOfWork;
  events: SimpleEventBus;
  qrSigner: QrTokenSigner;
  sellTicket: SellTicketUseCase;
  openCashShift: OpenCashShiftUseCase;
  closeCashShift: CloseCashShiftUseCase;
  getCashShiftReport: GetCashShiftReportUseCase;
  dispatchTrip: DispatchTripUseCase;
}

/**
 * Composition root shared by Tauri desktop/mobile and the Web PWA. The only
 * platform-specific seam is the SqliteExecutor implementation.
 */
export function createCoreServices(
  executor: SqliteExecutor,
  options: { qrSigner?: QrTokenSigner; clock?: Clock } = {},
): CoreServices {
  const db = createDrizzleClient(executor);
  const uow = new DrizzleUnitOfWork(db, executor);
  const clock = options.clock ?? systemClock;
  const ids = createIdGenerator(() => clock.now());
  const events = new SimpleEventBus();
  const qrSigner = options.qrSigner ?? createWebCryptoQrSigner(getOrCreateLocalQrSecret());
  const cashShiftDeps = { uow, clock, ids, events };
  const saleDeps = { uow, clock, ids, qrSigner, events };

  return {
    executor,
    db,
    uow,
    events,
    qrSigner,
    sellTicket: new SellTicketUseCase(saleDeps),
    openCashShift: new OpenCashShiftUseCase(cashShiftDeps),
    closeCashShift: new CloseCashShiftUseCase(cashShiftDeps),
    getCashShiftReport: new GetCashShiftReportUseCase({ uow }),
    dispatchTrip: new DispatchTripUseCase(cashShiftDeps),
  };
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
  options: { executor?: SqliteExecutor; clock?: Clock; qrSigner?: QrTokenSigner } = {},
): Promise<BootstrapResult> {
  const executor = options.executor ?? (await createBrowserExecutor());
  const clock = options.clock ?? systemClock;
  await runSqliteMigrations(executor);
  const db = createDrizzleClient(executor);
  const seeded = await seedDatabase(executor, db, { now: clock.now() });
  const core = createCoreServices(executor, { clock, qrSigner: options.qrSigner });
  return { ...core, seeded };
}
