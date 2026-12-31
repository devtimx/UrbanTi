import { beforeEach, describe, expect, it } from 'vitest';
import { DomainError, PIN_AUTH_ACTIONS } from '../src';
import {
  DISPATCHER_ID,
  DRIVER_ID,
  INACTIVE_USER_ID,
  OTHER_TENANT_ID,
  OWNER_ID,
  TENANT_ID,
  TERMINAL_ID,
  TEST_NOW,
  TEST_PINS,
  makeHarness,
  type TestHarness,
} from './helpers';

async function expectDomainError(promise: Promise<unknown>, code: string): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
    return error as DomainError;
  }
  throw new Error(`Expected DomainError ${code}, but operation resolved`);
}

describe('AuthenticateWithPinUseCase (offline identity)', () => {
  let h: TestHarness;

  beforeEach(() => {
    h = makeHarness();
  });

  function login(overrides: Partial<Parameters<TestHarness['authenticateWithPin']['execute']>[0]> = {}) {
    return h.authenticateWithPin.execute({
      tenantId: TENANT_ID,
      userId: DISPATCHER_ID,
      pin: TEST_PINS.dispatcher,
      terminalId: TERMINAL_ID,
      ...overrides,
    });
  }

  it('authenticates an active operator and grants a 12h offline lease without exposing the hash', async () => {
    const result = await login();

    expect(result.user).toEqual({
      id: DISPATCHER_ID,
      tenantId: TENANT_ID,
      fullName: 'Ana Torres',
      role: 'DISPATCHER',
      isActive: true,
    });
    expect('pinHash' in result.user).toBe(false);
    expect(result.lease).toEqual({
      tenantId: TENANT_ID,
      userId: DISPATCHER_ID,
      role: 'DISPATCHER',
      terminalId: TERMINAL_ID,
      issuedAt: TEST_NOW.toISOString(),
      expiresAt: new Date(TEST_NOW.getTime() + 12 * 60 * 60 * 1000).toISOString(),
    });

    const audit = h.store.auditLogs.find((entry) => entry.action === PIN_AUTH_ACTIONS.success);
    expect(audit).toMatchObject({ actorUserId: DISPATCHER_ID, entityType: 'user', entityId: DISPATCHER_ID });
    expect(audit!.metadataJson).not.toContain(TEST_PINS.dispatcher);
    expect(JSON.parse(audit!.metadataJson)).toMatchObject({ userId: DISPATCHER_ID, terminalId: TERMINAL_ID });

    // OWNER is also allowed to operate the POS.
    const owner = await login({ userId: OWNER_ID, pin: TEST_PINS.owner });
    expect(owner.lease.role).toBe('OWNER');
    expect(owner.user.fullName).toBe('Laura Mendoza');
  });

  it('locks after five consecutive failures, rejects even the correct PIN during the window, and unlocks after 5 minutes', async () => {
    for (const remaining of [4, 3, 2, 1]) {
      const error = await expectDomainError(login({ pin: '000000' }), 'INVALID_PIN');
      expect(error.details).toEqual({ remainingAttempts: remaining });
    }
    const locked = await expectDomainError(login({ pin: '000000' }), 'AUTH_LOCKED');
    expect(locked.details).toMatchObject({ maxFailedAttempts: 5, retryAfterSeconds: 300 });

    // Correct PIN is rejected while the lockout window is active.
    await expectDomainError(login(), 'AUTH_LOCKED');
    expect(h.store.auditLogs.filter((entry) => entry.action === PIN_AUTH_ACTIONS.failed)).toHaveLength(5);
    expect(h.store.auditLogs.filter((entry) => entry.action === PIN_AUTH_ACTIONS.success)).toHaveLength(0);

    // One millisecond past the 5-minute window the operator can authenticate again.
    h.setNow(new Date(TEST_NOW.getTime() + 5 * 60_000 + 1));
    const result = await login();
    expect(result.user.id).toBe(DISPATCHER_ID);
    expect(h.store.auditLogs.some((entry) => entry.action === PIN_AUTH_ACTIONS.success)).toBe(true);
  });

  it('resets the failed-attempt counter after a successful login and isolates lockouts per user', async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await expectDomainError(login({ pin: '000000' }), 'INVALID_PIN');
    }
    await login();

    for (const remaining of [4, 3, 2, 1]) {
      const error = await expectDomainError(login({ pin: '000000' }), 'INVALID_PIN');
      expect(error.details).toEqual({ remainingAttempts: remaining });
    }
    await expectDomainError(login({ pin: '000000' }), 'AUTH_LOCKED');

    // Locking the dispatcher never locks another operator.
    const owner = await login({ userId: OWNER_ID, pin: TEST_PINS.owner });
    expect(owner.user.role).toBe('OWNER');
  });

  it('enforces active users, allowed roles, tenant isolation and input validation', async () => {
    await expectDomainError(login({ userId: DRIVER_ID, pin: TEST_PINS.driver }), 'FORBIDDEN_ROLE');
    await expectDomainError(login({ userId: INACTIVE_USER_ID, pin: TEST_PINS.inactive }), 'USER_INACTIVE');
    await expectDomainError(login({ userId: 'missing-user' }), 'USER_NOT_FOUND');
    await expectDomainError(login({ tenantId: OTHER_TENANT_ID }), 'USER_NOT_FOUND');
    await expectDomainError(login({ pin: '123' }), 'VALIDATION_ERROR');
    await expectDomainError(login({ pin: '123456789' }), 'VALIDATION_ERROR');
    await expectDomainError(login({ pin: '12ab56' }), 'VALIDATION_ERROR');
    await expectDomainError(login({ terminalId: 'terminal inválido' }), 'VALIDATION_ERROR');

    const dispatcher = h.store.users.find((user) => user.id === DISPATCHER_ID)!;
    dispatcher.isActive = false;
    await expectDomainError(login(), 'USER_INACTIVE');

    expect(h.store.auditLogs.filter((entry) => entry.action === PIN_AUTH_ACTIONS.success)).toHaveLength(0);
  });

  it('serializes concurrent failed attempts so parallel guessing cannot bypass the lockout', async () => {
    const outcomes = await Promise.allSettled(Array.from({ length: 7 }, () => login({ pin: '000000' })));
    const reasons = outcomes.map((outcome) => (outcome as PromiseRejectedResult).reason as DomainError);
    expect(reasons.filter((error) => error.code === 'INVALID_PIN')).toHaveLength(4);
    expect(reasons.filter((error) => error.code === 'AUTH_LOCKED')).toHaveLength(3);
    expect(h.store.auditLogs.filter((entry) => entry.action === PIN_AUTH_ACTIONS.failed)).toHaveLength(5);
  });
});
