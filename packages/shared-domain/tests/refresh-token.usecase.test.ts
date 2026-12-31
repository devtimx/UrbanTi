import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_REFRESH_TOKEN_TTL_SECONDS, DomainError, REFRESH_AUTH_ACTIONS } from '../src';
import {
  DISPATCHER_ID,
  DRIVER_ID,
  INACTIVE_USER_ID,
  OWNER_ID,
  TENANT_ID,
  TERMINAL_ID,
  TEST_NOW,
  makeHarness,
  type TestHarness,
} from './helpers';

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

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

function issue(h: TestHarness, overrides: { tenantId?: string; userId?: string; terminalId?: string } = {}) {
  return h.issueRefreshToken.execute({
    tenantId: overrides.tenantId ?? TENANT_ID,
    userId: overrides.userId ?? DISPATCHER_ID,
    terminalId: overrides.terminalId ?? TERMINAL_ID,
  });
}

function userById(h: TestHarness, id: string) {
  return h.store.users.find((user) => user.id === id)!;
}

describe('refresh token lifecycle (opaque rotation with reuse detection)', () => {
  let h: TestHarness;

  beforeEach(() => {
    h = makeHarness();
  });

  it('issues a 256-bit opaque token, stores only its SHA-256 hash and rotates it atomically', async () => {
    const issued = await issue(h);

    expect(issued.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(issued.refreshExpiresInSeconds).toBe(DEFAULT_REFRESH_TOKEN_TTL_SECONDS);
    expect(issued.refreshTokenExpiresAt).toBe(
      new Date(TEST_NOW.getTime() + DEFAULT_REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString(),
    );
    expect(issued.terminalId).toBe(TERMINAL_ID);
    expect(issued.user).toEqual({
      id: DISPATCHER_ID,
      tenantId: TENANT_ID,
      fullName: 'Ana Torres',
      role: 'DISPATCHER',
      isActive: true,
    });
    expect('pinHash' in issued.user).toBe(false);

    expect(h.store.refreshTokens).toHaveLength(1);
    const first = h.store.refreshTokens[0]!;
    expect(first).toMatchObject({
      tenantId: TENANT_ID,
      userId: DISPATCHER_ID,
      tokenHash: sha256(issued.refreshToken),
      role: 'DISPATCHER',
      terminalId: TERMINAL_ID,
      issuedAt: TEST_NOW.toISOString(),
      rotatedAt: null,
      revokedAt: null,
      revokedReason: null,
      replacedByTokenId: null,
    });
    expect(first.tokenHash).not.toBe(issued.refreshToken);

    const rotateAt = new Date(TEST_NOW.getTime() + 60_000);
    h.setNow(rotateAt);
    const rotated = await h.rotateRefreshToken.execute({ refreshToken: issued.refreshToken });

    expect(rotated.refreshToken).not.toBe(issued.refreshToken);
    expect(rotated.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(rotated.refreshTokenExpiresAt).toBe(
      new Date(rotateAt.getTime() + DEFAULT_REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString(),
    );
    expect(rotated.user.id).toBe(DISPATCHER_ID);
    expect(rotated.terminalId).toBe(TERMINAL_ID);

    expect(h.store.refreshTokens).toHaveLength(2);
    const second = h.store.refreshTokens[1]!;
    expect(second.familyId).toBe(first.familyId);
    expect(second.tokenHash).toBe(sha256(rotated.refreshToken));
    expect(second.issuedAt).toBe(rotateAt.toISOString());
    expect(second.rotatedAt).toBeNull();

    expect(h.store.refreshTokens[0]).toMatchObject({
      rotatedAt: rotateAt.toISOString(),
      revokedAt: rotateAt.toISOString(),
      revokedReason: 'ROTATED',
      replacedByTokenId: second.id,
    });

    const rotatedAudit = h.store.auditLogs.find((entry) => entry.action === REFRESH_AUTH_ACTIONS.rotated);
    expect(rotatedAudit).toBeDefined();
    expect(JSON.parse(rotatedAudit!.metadataJson)).toMatchObject({
      familyId: first.familyId,
      previousTokenId: first.id,
      tokenId: second.id,
      terminalId: TERMINAL_ID,
    });

    const serializedAudit = JSON.stringify(h.store.auditLogs);
    expect(serializedAudit).not.toContain(issued.refreshToken);
    expect(serializedAudit).not.toContain(rotated.refreshToken);
    expect(serializedAudit).not.toContain(first.tokenHash);
    expect(serializedAudit).not.toContain(second.tokenHash);
  });

  it('treats replay of a rotated token as reuse, revokes the whole family and audits without secrets', async () => {
    const issued = await issue(h);
    const rotated = await h.rotateRefreshToken.execute({ refreshToken: issued.refreshToken });
    const first = h.store.refreshTokens[0]!;
    const second = h.store.refreshTokens[1]!;

    h.setNow(new Date(TEST_NOW.getTime() + 120_000));
    await expectDomainError(
      h.rotateRefreshToken.execute({ refreshToken: issued.refreshToken }),
      'REFRESH_TOKEN_REUSED',
    );

    expect(h.store.refreshTokens).toHaveLength(2);
    expect(h.store.refreshTokens[0]).toMatchObject({ revokedReason: 'ROTATED', replacedByTokenId: second.id });
    expect(h.store.refreshTokens[1]).toMatchObject({
      id: second.id,
      familyId: first.familyId,
      rotatedAt: null,
      revokedAt: new Date(TEST_NOW.getTime() + 120_000).toISOString(),
      revokedReason: 'REUSE_DETECTED',
    });

    const reuseAudit = h.store.auditLogs.filter((entry) => entry.action === REFRESH_AUTH_ACTIONS.reuseDetected);
    expect(reuseAudit).toHaveLength(1);
    expect(reuseAudit[0]).toMatchObject({
      actorUserId: DISPATCHER_ID,
      entityType: 'user',
      entityId: DISPATCHER_ID,
    });
    expect(JSON.parse(reuseAudit[0]!.metadataJson)).toMatchObject({
      familyId: first.familyId,
      tokenId: first.id,
      terminalId: TERMINAL_ID,
    });

    // The legitimate successor is revoked too and cannot be exchanged.
    await expectDomainError(
      h.rotateRefreshToken.execute({ refreshToken: rotated.refreshToken }),
      'REFRESH_TOKEN_INVALID',
    );

    const serializedAudit = JSON.stringify(h.store.auditLogs);
    expect(serializedAudit).not.toContain(issued.refreshToken);
    expect(serializedAudit).not.toContain(rotated.refreshToken);
    expect(serializedAudit).not.toContain(first.tokenHash);
    expect(serializedAudit).not.toContain(second.tokenHash);
  });

  it('serializes concurrent rotations so exactly one succeeds and the loser revokes the family as reuse', async () => {
    const issued = await issue(h);

    const outcomes = await Promise.allSettled([
      h.rotateRefreshToken.execute({ refreshToken: issued.refreshToken }),
      h.rotateRefreshToken.execute({ refreshToken: issued.refreshToken }),
    ]);

    const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = (rejected[0] as PromiseRejectedResult).reason as DomainError;
    expect(reason).toBeInstanceOf(DomainError);
    expect(reason.code).toBe('REFRESH_TOKEN_REUSED');

    const winner = (fulfilled[0] as PromiseFulfilledResult<{ refreshToken: string }>).value;
    expect(h.store.refreshTokens).toHaveLength(2);
    expect(h.store.refreshTokens[0]).toMatchObject({ revokedReason: 'ROTATED' });
    expect(h.store.refreshTokens[1]).toMatchObject({ revokedReason: 'REUSE_DETECTED' });
    expect(h.store.refreshTokens[1]!.tokenHash).toBe(sha256(winner.refreshToken));

    await expectDomainError(
      h.rotateRefreshToken.execute({ refreshToken: winner.refreshToken }),
      'REFRESH_TOKEN_INVALID',
    );
  });

  it('rejects expired tokens, revokes the family as expired and never extends its lifetime', async () => {
    const issued = await issue(h);
    h.setNow(new Date(TEST_NOW.getTime() + DEFAULT_REFRESH_TOKEN_TTL_SECONDS * 1000 + 1));

    await expectDomainError(
      h.rotateRefreshToken.execute({ refreshToken: issued.refreshToken }),
      'REFRESH_TOKEN_EXPIRED',
    );
    expect(h.store.refreshTokens).toHaveLength(1);
    const row = h.store.refreshTokens[0]!;
    expect(row.revokedAt).not.toBeNull();
    expect(row.revokedReason).toBe('TOKEN_EXPIRED');

    await expectDomainError(
      h.rotateRefreshToken.execute({ refreshToken: issued.refreshToken }),
      'REFRESH_TOKEN_EXPIRED',
    );
  });

  it('revalidates the user role and active flag, revoking the family on denial', async () => {
    const issued = await issue(h);
    userById(h, DISPATCHER_ID).isActive = false;

    await expectDomainError(
      h.rotateRefreshToken.execute({ refreshToken: issued.refreshToken }),
      'USER_INACTIVE',
    );

    const row = h.store.refreshTokens[0]!;
    expect(row.revokedReason).toBe('USER_DENIED');
    expect(row.revokedAt).not.toBeNull();
    const deniedAudit = h.store.auditLogs.find((entry) => entry.action === REFRESH_AUTH_ACTIONS.denied);
    expect(deniedAudit).toBeDefined();
    expect(JSON.parse(deniedAudit!.metadataJson)).toMatchObject({
      reason: 'USER_INACTIVE',
      familyId: row.familyId,
    });

    // Reactivating the user does not resurrect the revoked token.
    userById(h, DISPATCHER_ID).isActive = true;
    await expectDomainError(
      h.rotateRefreshToken.execute({ refreshToken: issued.refreshToken }),
      'REFRESH_TOKEN_INVALID',
    );

    // A role downgrade to DRIVER also revokes the family.
    const secondIssue = await issue(h);
    userById(h, DISPATCHER_ID).role = 'DRIVER';
    await expectDomainError(
      h.rotateRefreshToken.execute({ refreshToken: secondIssue.refreshToken }),
      'FORBIDDEN_ROLE',
    );
    expect(h.store.refreshTokens.find((token) => token.tokenHash === sha256(secondIssue.refreshToken))).toMatchObject({
      revokedReason: 'USER_DENIED',
    });
  });

  it('rejects issue for unauthorized/inactive users and validates input strictly', async () => {
    await expectDomainError(issue(h, { userId: DRIVER_ID }), 'FORBIDDEN_ROLE');
    await expectDomainError(issue(h, { userId: INACTIVE_USER_ID }), 'USER_INACTIVE');
    await expectDomainError(issue(h, { userId: 'missing-user' }), 'USER_NOT_FOUND');
    await expectDomainError(issue(h, { terminalId: 'bad terminal' }), 'VALIDATION_ERROR');
    expect(h.store.refreshTokens).toHaveLength(0);

    const owner = await issue(h, { userId: OWNER_ID });
    expect(owner.user.role).toBe('OWNER');
    expect(owner.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('rejects unknown and malformed refresh tokens without leaking storage details', async () => {
    await expectDomainError(
      h.rotateRefreshToken.execute({ refreshToken: 'A'.repeat(43) }),
      'REFRESH_TOKEN_INVALID',
    );
    await expectDomainError(h.rotateRefreshToken.execute({ refreshToken: 'short' }), 'VALIDATION_ERROR');
    await expectDomainError(
      h.rotateRefreshToken.execute({ refreshToken: 'has spaces and is long enough to pass length 0123456789' }),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      h.rotateRefreshToken.execute({ refreshToken: 'A'.repeat(43), tenantId: TENANT_ID } as never),
      'VALIDATION_ERROR',
    );
  });

  it('logs out idempotently by revoking the whole family from any token in it', async () => {
    const issued = await issue(h);
    const rotated = await h.rotateRefreshToken.execute({ refreshToken: issued.refreshToken });

    await h.revokeRefreshToken.execute({ refreshToken: issued.refreshToken });

    const activeRows = h.store.refreshTokens.filter((row) => row.revokedReason !== 'ROTATED');
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0]).toMatchObject({
      tokenHash: sha256(rotated.refreshToken),
      revokedReason: 'LOGOUT',
    });
    await expectDomainError(
      h.rotateRefreshToken.execute({ refreshToken: rotated.refreshToken }),
      'REFRESH_TOKEN_INVALID',
    );

    const logoutAudits = h.store.auditLogs.filter((entry) => entry.action === REFRESH_AUTH_ACTIONS.loggedOut);
    expect(logoutAudits).toHaveLength(1);
    expect(JSON.stringify(h.store.auditLogs)).not.toContain(issued.refreshToken);
    expect(JSON.stringify(h.store.auditLogs)).not.toContain(rotated.refreshToken);

    // Unknown tokens are a silent no-op; malformed payloads still fail validation.
    await h.revokeRefreshToken.execute({ refreshToken: 'B'.repeat(43) });
    expect(h.store.auditLogs.filter((entry) => entry.action === REFRESH_AUTH_ACTIONS.loggedOut)).toHaveLength(1);
    await expectDomainError(h.revokeRefreshToken.execute({ refreshToken: 'short' }), 'VALIDATION_ERROR');
  });
});
