import { DomainError } from '../errors';
import type { Clock, IdGenerator, PinHasher, Repositories, UnitOfWork } from '../ports';
import { parseWithSchema, pinLoginInputSchema, type PinLoginInput } from '../schemas';
import type { AuditLog, AuthLease, PinLoginResult, UserRole } from '../types';
import { assertActiveUserWithRole } from './shared';

export const PIN_AUTH_ACTIONS = {
  success: 'auth.pin_success',
  failed: 'auth.pin_failed',
} as const;

export const DEFAULT_PIN_MAX_ATTEMPTS = 5;
export const DEFAULT_PIN_LOCKOUT_WINDOW_MS = 5 * 60_000;
export const DEFAULT_OFFLINE_LEASE_TTL_MS = 12 * 60 * 60_000;
export const POS_LOGIN_ROLES: readonly UserRole[] = ['OWNER', 'DISPATCHER'];

export interface PinAuthConfig {
  maxFailedAttempts?: number;
  lockoutWindowMs?: number;
  leaseTtlMs?: number;
  allowedRoles?: readonly UserRole[];
}

export interface PinAuthDeps {
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  pinHasher: PinHasher;
  config?: PinAuthConfig;
}

type AuthOutcome =
  | { status: 'authenticated'; result: PinLoginResult }
  | { status: 'invalid_pin'; remainingAttempts: number }
  | { status: 'locked'; retryAfterSeconds: number; maxFailedAttempts: number };

interface FailureHistory {
  count: number;
  /** Failure timestamps (ms) still inside the window, newest first. */
  timestamps: number[];
}

function parseTimestamp(iso: string): number {
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : 0;
}

/** Audit IDs are time-ordered UUIDv7 values, so they break ties for equal timestamps. */
function compareNewestFirst(a: AuditLog, b: AuditLog): number {
  const diff = parseTimestamp(b.createdAt) - parseTimestamp(a.createdAt);
  if (diff !== 0) return diff;
  return b.id.localeCompare(a.id);
}

/**
 * Counts consecutive failed attempts since the last successful login within the
 * sliding window. Successful authentication resets the counter, and old
 * failures age out automatically once the window passes.
 */
function readFailureHistory(entries: readonly AuditLog[], userId: string, nowMs: number, windowMs: number): FailureHistory {
  const windowStart = nowMs - windowMs;
  const relevant = entries
    .filter(
      (entry) =>
        entry.entityType === 'user' &&
        entry.entityId === userId &&
        (entry.action === PIN_AUTH_ACTIONS.success || entry.action === PIN_AUTH_ACTIONS.failed),
    )
    .sort(compareNewestFirst);

  const timestamps: number[] = [];
  for (const entry of relevant) {
    const at = parseTimestamp(entry.createdAt);
    if (at <= windowStart) break;
    if (entry.action === PIN_AUTH_ACTIONS.success) break;
    timestamps.push(at);
  }
  return { count: timestamps.length, timestamps };
}

function computeRetryAfterSeconds(history: FailureHistory, nowMs: number, windowMs: number, maxAttempts: number): number {
  if (history.count < maxAttempts || history.timestamps.length === 0) return 0;
  // Once the maxAttempts-th newest failure ages out, fewer than maxAttempts remain in the window.
  const index = Math.min(history.timestamps.length - 1, maxAttempts - 1);
  const unlockAtMs = history.timestamps[index]! + windowMs;
  return Math.max(1, Math.ceil((unlockAtMs - nowMs) / 1000));
}

/**
 * Offline PIN authentication with rate limiting and an offline authorization lease.
 *
 * - Lockout state is derived from the append-only audit log (`auth.pin_failed` /
 *   `auth.pin_success`), so it survives app restarts and never stores raw PINs.
 * - Failed attempts never roll back their audit entry: the transaction returns an
 *   outcome and the DomainError is thrown after commit.
 */
export class AuthenticateWithPinUseCase {
  private readonly maxFailedAttempts: number;
  private readonly lockoutWindowMs: number;
  private readonly leaseTtlMs: number;
  private readonly allowedRoles: readonly UserRole[];

  constructor(private readonly deps: PinAuthDeps) {
    const config = deps.config ?? {};
    this.maxFailedAttempts = config.maxFailedAttempts ?? DEFAULT_PIN_MAX_ATTEMPTS;
    this.lockoutWindowMs = config.lockoutWindowMs ?? DEFAULT_PIN_LOCKOUT_WINDOW_MS;
    this.leaseTtlMs = config.leaseTtlMs ?? DEFAULT_OFFLINE_LEASE_TTL_MS;
    this.allowedRoles = config.allowedRoles ?? POS_LOGIN_ROLES;
  }

  async execute(rawInput: PinLoginInput): Promise<PinLoginResult> {
    const input = parseWithSchema(pinLoginInputSchema, rawInput);
    const outcome = await this.deps.uow.transaction<AuthOutcome>((repos) =>
      this.authenticateInsideTransaction(repos, input),
    );

    if (outcome.status === 'authenticated') return outcome.result;
    if (outcome.status === 'locked') {
      throw new DomainError('AUTH_LOCKED', 'Too many failed PIN attempts; authentication is temporarily locked', {
        retryAfterSeconds: outcome.retryAfterSeconds,
        maxFailedAttempts: outcome.maxFailedAttempts,
      });
    }
    throw new DomainError('INVALID_PIN', 'PIN is incorrect', {
      remainingAttempts: outcome.remainingAttempts,
    });
  }

  private async authenticateInsideTransaction(repos: Repositories, input: PinLoginInput): Promise<AuthOutcome> {
    const now = this.deps.clock.now();
    const nowIso = now.toISOString();
    const nowMs = now.getTime();
    const user = await repos.users.findById(input.tenantId, input.userId);
    const actor = assertActiveUserWithRole(user, this.allowedRoles);

    const auditEntries = await repos.auditLogs.listByTenant(input.tenantId, 5000);
    const history = readFailureHistory(auditEntries, actor.id, nowMs, this.lockoutWindowMs);
    if (history.count >= this.maxFailedAttempts) {
      return {
        status: 'locked',
        retryAfterSeconds: computeRetryAfterSeconds(history, nowMs, this.lockoutWindowMs, this.maxFailedAttempts),
        maxFailedAttempts: this.maxFailedAttempts,
      };
    }

    const valid = await this.deps.pinHasher.verify(input.pin, actor.pinHash);
    if (!valid) {
      const failedCount = history.count + 1;
      await repos.auditLogs.append({
        id: this.deps.ids.next(),
        tenantId: input.tenantId,
        actorUserId: actor.id,
        action: PIN_AUTH_ACTIONS.failed,
        entityType: 'user',
        entityId: actor.id,
        metadataJson: JSON.stringify({
          userId: actor.id,
          terminalId: input.terminalId,
          failedAttempts: failedCount,
          maxFailedAttempts: this.maxFailedAttempts,
        }),
        createdAt: nowIso,
      });
      if (failedCount >= this.maxFailedAttempts) {
        const updated: FailureHistory = { count: failedCount, timestamps: [nowMs, ...history.timestamps] };
        return {
          status: 'locked',
          retryAfterSeconds: computeRetryAfterSeconds(updated, nowMs, this.lockoutWindowMs, this.maxFailedAttempts),
          maxFailedAttempts: this.maxFailedAttempts,
        };
      }
      return { status: 'invalid_pin', remainingAttempts: this.maxFailedAttempts - failedCount };
    }

    const expiresAt = new Date(nowMs + this.leaseTtlMs).toISOString();
    const lease: AuthLease = {
      tenantId: actor.tenantId,
      userId: actor.id,
      role: actor.role,
      terminalId: input.terminalId,
      issuedAt: nowIso,
      expiresAt,
    };
    await repos.auditLogs.append({
      id: this.deps.ids.next(),
      tenantId: input.tenantId,
      actorUserId: actor.id,
      action: PIN_AUTH_ACTIONS.success,
      entityType: 'user',
      entityId: actor.id,
      metadataJson: JSON.stringify({ userId: actor.id, terminalId: input.terminalId, leaseExpiresAt: expiresAt }),
      createdAt: nowIso,
    });

    return {
      status: 'authenticated',
      result: {
        lease,
        user: {
          id: actor.id,
          tenantId: actor.tenantId,
          fullName: actor.fullName,
          role: actor.role,
          isActive: actor.isActive,
        },
      },
    };
  }
}
