import type { QrTokenVerifier } from '@urbanti/shared-domain';
import { createWebCryptoQrSigner } from '@/infra/qr-crypto';
import { createFixedClock } from '@/infra/clock';
import { NodeSqliteExecutor } from '@/db/drivers/node-sqlite';
import { bootstrapApp, type BootstrapResult, type CoreServiceOptions } from '@/app/container';
import { generateUuidV7 } from '@/infra/uuidv7';
import { SEED_DISPATCHER_ID, SEED_OWNER_ID, SEED_TENANT_ID } from '@/db/seed';

export interface TestApp extends BootstrapResult {
  executor: NodeSqliteExecutor;
  clock: ReturnType<typeof createFixedClock>;
  qrVerifier: QrTokenVerifier;
  newKey(): string;
}

/** Boots the real local SQLite stack (node:sqlite + Drizzle + migrations + seed) with a fixed clock. */
export async function createTestApp(options: CoreServiceOptions = {}): Promise<TestApp> {
  const executor = new NodeSqliteExecutor(':memory:');
  const clock = createFixedClock(new Date(2030, 0, 15, 10, 0, 0));
  const secret = new Uint8Array(32).fill(7);
  const qrSigner = createWebCryptoQrSigner(secret);
  const app = await bootstrapApp({ executor, clock, qrSigner, terminalId: 'CAJA-01', ...options });
  return {
    ...app,
    executor,
    clock,
    qrVerifier: qrSigner,
    newKey: () => generateUuidV7(clock.now().getTime()),
  };
}

export async function openDefaultShift(
  app: TestApp,
  openingCashCents = 50_000,
  userId = SEED_DISPATCHER_ID,
  terminalId = 'CAJA-01',
) {
  return app.openCashShift.execute({
    tenantId: SEED_TENANT_ID,
    terminalId,
    userId,
    openingCashCents,
  });
}

export const TEST_SELL_BASE = {
  tenantId: SEED_TENANT_ID,
  passengerName: 'María López Hernández',
  passengerPhone: '4431234567',
  paymentMethod: 'CASH' as const,
  saleChannel: 'POS_OFFLINE' as const,
  terminalId: 'CAJA-01',
  operatorUserId: SEED_DISPATCHER_ID,
};

export { SEED_DISPATCHER_ID, SEED_OWNER_ID, SEED_TENANT_ID };
