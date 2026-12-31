import { describe, expect, it } from 'vitest';
import { DomainError, PIN_AUTH_ACTIONS, isDomainError } from '@urbanti/shared-domain';
import { SEED_DEMO_PINS, SEED_DISPATCHER_ID, SEED_DRIVER_USER_ID, SEED_OWNER_ID, SEED_STOP_IDS, SEED_TENANT_ID, SEED_TRIP_FIXED_TOMORROW_ID } from '@/db/seed';
import { createWebCryptoPinHasher, parsePbkdf2Hash } from '@/infra/pin-pbkdf2';
import { FALLBACK_TERMINAL_ID, TERMINAL_STORAGE_KEY, getOrCreateTerminalId } from '@/infra/terminal';
import { createIdGenerator, generateUuidV7 } from '@/infra/uuidv7';
import {
  SESSION_STORAGE_KEY,
  parseStoredSession,
  readStoredSession,
  sessionFromLogin,
  type PosSession,
  type SessionStorage,
} from '@/store/session-store';
import { TEST_SELL_BASE, createTestApp, openDefaultShift } from './helpers';

async function expectDomainCode(promise: Promise<unknown>, code: string): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    if (!isDomainError(error)) throw error;
    expect(error.code).toBe(code);
    return error;
  }
  throw new Error(`Expected DomainError ${code} but the operation resolved`);
}

function memoryStorage(initial: Record<string, string> = {}): SessionStorage & { values: Map<string, string> } {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

describe('Offline identity (PBKDF2 PIN + lease)', () => {
  it('hashes and verifies PINs with PBKDF2-SHA256 using random salts and rejects malformed hashes', async () => {
    const hasher = createWebCryptoPinHasher();
    const first = await hasher.hash('135790');
    const second = await hasher.hash('135790');

    expect(first).not.toBe(second);
    expect(first.startsWith('pbkdf2_sha256$600000$')).toBe(true);
    expect(parsePbkdf2Hash(first)?.iterations).toBe(600000);
    expect(await hasher.verify('135790', first)).toBe(true);
    expect(await hasher.verify('135790', second)).toBe(true);
    expect(await hasher.verify('000000', first)).toBe(false);
    expect(await hasher.verify('135790', 'LOCKED_NO_PIN_CONFIGURED')).toBe(false);
    expect(await hasher.verify('135790', 'pbkdf2_sha256$1$AAAA$AAAA')).toBe(false);
    expect(parsePbkdf2Hash(`pbkdf2_sha256$600000$!!$` + 'A'.repeat(44))).toBeNull();
  });

  it('authenticates seeded operators with real PBKDF2 hashes and records audit events without the PIN', async () => {
    const app = await createTestApp();

    const dispatcher = await app.authenticateWithPin.execute({
      tenantId: SEED_TENANT_ID,
      userId: SEED_DISPATCHER_ID,
      pin: SEED_DEMO_PINS.dispatcher,
      terminalId: 'CAJA-01',
    });
    expect(dispatcher.user).toMatchObject({ id: SEED_DISPATCHER_ID, role: 'DISPATCHER', fullName: 'Ana Torres' });
    expect('pinHash' in dispatcher.user).toBe(false);
    expect(dispatcher.lease).toMatchObject({
      tenantId: SEED_TENANT_ID,
      userId: SEED_DISPATCHER_ID,
      role: 'DISPATCHER',
      terminalId: 'CAJA-01',
      issuedAt: app.clock.now().toISOString(),
      expiresAt: new Date(app.clock.now().getTime() + 12 * 60 * 60 * 1000).toISOString(),
    });

    const owner = await app.authenticateWithPin.execute({
      tenantId: SEED_TENANT_ID,
      userId: SEED_OWNER_ID,
      pin: SEED_DEMO_PINS.owner,
      terminalId: 'CAJA-01',
    });
    expect(owner.user.role).toBe('OWNER');

    const wrong = await expectDomainCode(
      app.authenticateWithPin.execute({
        tenantId: SEED_TENANT_ID,
        userId: SEED_DISPATCHER_ID,
        pin: '000000',
        terminalId: 'CAJA-01',
      }),
      'INVALID_PIN',
    );
    expect(wrong.details).toEqual({ remainingAttempts: 4 });

    await expectDomainCode(
      app.authenticateWithPin.execute({
        tenantId: SEED_TENANT_ID,
        userId: SEED_DRIVER_USER_ID,
        pin: SEED_DEMO_PINS.driver,
        terminalId: 'CAJA-01',
      }),
      'FORBIDDEN_ROLE',
    );

    const audits = await app.uow.read((repos) => repos.auditLogs.listByTenant(SEED_TENANT_ID, 20));
    expect(audits.map((entry) => entry.action)).toEqual(
      expect.arrayContaining([PIN_AUTH_ACTIONS.success, PIN_AUTH_ACTIONS.failed]),
    );
    const serialized = JSON.stringify(audits);
    expect(serialized).not.toContain(SEED_DEMO_PINS.dispatcher);
    expect(serialized).not.toContain(SEED_DEMO_PINS.owner);
  });

  it('locks a seeded operator in SQLite after five wrong PINs even if the correct PIN is provided next', async () => {
    const app = await createTestApp();
    for (const remaining of [4, 3, 2, 1]) {
      const error = await expectDomainCode(
        app.authenticateWithPin.execute({
          tenantId: SEED_TENANT_ID,
          userId: SEED_DISPATCHER_ID,
          pin: '000000',
          terminalId: 'CAJA-01',
        }),
        'INVALID_PIN',
      );
      expect(error.details).toEqual({ remainingAttempts: remaining });
    }
    const locked = await expectDomainCode(
      app.authenticateWithPin.execute({
        tenantId: SEED_TENANT_ID,
        userId: SEED_DISPATCHER_ID,
        pin: '000000',
        terminalId: 'CAJA-01',
      }),
      'AUTH_LOCKED',
    );
    expect(locked.details).toMatchObject({ maxFailedAttempts: 5, retryAfterSeconds: 300 });

    await expectDomainCode(
      app.authenticateWithPin.execute({
        tenantId: SEED_TENANT_ID,
        userId: SEED_DISPATCHER_ID,
        pin: SEED_DEMO_PINS.dispatcher,
        terminalId: 'CAJA-01',
      }),
      'AUTH_LOCKED',
    );
  });

  it('persists a unique terminal ID per installation and falls back safely', () => {
    const storage = memoryStorage();
    const first = getOrCreateTerminalId(storage);
    expect(first).toMatch(/^CAJA-[0-9A-F]{4}$/);
    expect(storage.values.get(TERMINAL_STORAGE_KEY)).toBe(first);
    expect(getOrCreateTerminalId(storage)).toBe(first);

    storage.values.set(TERMINAL_STORAGE_KEY, 'bad id!');
    const regenerated = getOrCreateTerminalId(storage);
    expect(regenerated).toMatch(/^CAJA-[0-9A-F]{4}$/);
    expect(storage.values.get(TERMINAL_STORAGE_KEY)).toBe(regenerated);

    expect(getOrCreateTerminalId(null)).toBe(FALLBACK_TERMINAL_ID);
  });

  it('validates persisted session leases, drops expired sessions and never stores PIN hashes', () => {
    const login = {
      lease: {
        tenantId: SEED_TENANT_ID,
        userId: SEED_DISPATCHER_ID,
        role: 'DISPATCHER' as const,
        terminalId: 'CAJA-01',
        issuedAt: '2030-01-15T10:00:00.000Z',
        expiresAt: '2030-01-15T22:00:00.000Z',
      },
      user: {
        id: SEED_DISPATCHER_ID,
        tenantId: SEED_TENANT_ID,
        fullName: 'Ana Torres',
        role: 'DISPATCHER' as const,
        isActive: true,
      },
    };
    const session: PosSession = sessionFromLogin(login);
    const nowMs = Date.parse('2030-01-15T12:00:00.000Z');

    expect(session.fullName).toBe('Ana Torres');
    expect('pinHash' in session).toBe(false);
    expect(parseStoredSession(JSON.stringify(session), nowMs)).toEqual(session);
    expect(parseStoredSession(JSON.stringify(session), Date.parse('2030-01-15T22:00:00.000Z'))).toBeNull();
    expect(parseStoredSession('not json', nowMs)).toBeNull();
    expect(parseStoredSession(JSON.stringify({ ...session, terminalId: 'bad id' }), nowMs)).toBeNull();
    expect(parseStoredSession(JSON.stringify({ ...session, role: 'ADMIN' }), nowMs)).toBeNull();

    const storage = memoryStorage({ [SESSION_STORAGE_KEY]: JSON.stringify(session) });
    expect(readStoredSession(storage, nowMs)?.userId).toBe(SEED_DISPATCHER_ID);
    expect(readStoredSession(storage, Date.parse('2030-01-16T00:00:00.000Z'))).toBeNull();
    expect(storage.values.has(SESSION_STORAGE_KEY)).toBe(false);
  });

  it('generates strictly increasing UUIDv7 identifiers within the same millisecond', () => {
    const generator = createIdGenerator(() => new Date('2030-01-15T10:00:00.000Z'));
    const values = Array.from({ length: 50 }, () => generator.next());
    expect(new Set(values).size).toBe(50);
    expect([...values].sort()).toEqual(values);

    const single = generateUuidV7(Date.parse('2030-01-15T10:00:00.000Z'));
    expect(single).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('Multi-terminal folios (SQLite integration)', () => {
  it('issues unique folios per terminal and per online channel', async () => {
    const app = await createTestApp();
    await openDefaultShift(app);
    await app.openCashShift.execute({
      tenantId: SEED_TENANT_ID,
      terminalId: 'CAJA-02',
      userId: SEED_DISPATCHER_ID,
      openingCashCents: 0,
    });

    const base = {
      ...TEST_SELL_BASE,
      tripId: SEED_TRIP_FIXED_TOMORROW_ID,
      originStopId: SEED_STOP_IDS.s0,
      destinationStopId: SEED_STOP_IDS.s3,
      passengerType: 'ADULT' as const,
      cashReceivedCents: 6000,
    };

    const first = await app.sellTicket.execute({ ...base, seatNumbers: [1], terminalId: 'CAJA-01', idempotencyKey: app.newKey() });
    const second = await app.sellTicket.execute({ ...base, seatNumbers: [2], terminalId: 'CAJA-02', idempotencyKey: app.newKey() });
    const third = await app.sellTicket.execute({ ...base, seatNumbers: [3], terminalId: 'CAJA-01', idempotencyKey: app.newKey() });

    expect(first.tickets[0]!.folio).toBe('URB-CAJA-01-2030-000001');
    expect(second.tickets[0]!.folio).toBe('URB-CAJA-02-2030-000001');
    expect(third.tickets[0]!.folio).toBe('URB-CAJA-01-2030-000002');

    const online = await app.sellTicket.execute({
      tenantId: SEED_TENANT_ID,
      tripId: SEED_TRIP_FIXED_TOMORROW_ID,
      seatNumbers: [4],
      originStopId: SEED_STOP_IDS.s0,
      destinationStopId: SEED_STOP_IDS.s3,
      passengerName: 'Pasajero Web Prueba',
      passengerType: 'ADULT',
      paymentMethod: 'MERCADOPAGO',
      saleChannel: 'WEB_PWA',
      idempotencyKey: app.newKey(),
    });
    expect(online.tickets[0]!.folio).toBe('URB-WEB-2030-000001');
  });
});
