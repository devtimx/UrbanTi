import { DomainError } from '../errors';
import type {
  Clock,
  IdGenerator,
  RefreshTokenGenerator,
  RefreshTokenHasher,
  Repositories,
  UnitOfWork,
} from '../ports';
import {
  issueRefreshTokenInputSchema,
  parseWithSchema,
  refreshTokenInputSchema,
  type IssueRefreshTokenInput,
  type RefreshTokenInput,
} from '../schemas';
import type { AuthenticatedUser, RefreshToken, User, UserRole } from '../types';
import { POS_LOGIN_ROLES } from './auth';
import { assertActiveUserWithRole } from './shared';

export const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
export const MIN_REFRESH_TOKEN_TTL_SECONDS = 300;
export const MAX_REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;

export const REFRESH_AUTH_ACTIONS = {
  rotated: 'auth.refresh_rotated',
  reuseDetected: 'auth.refresh_reuse_detected',
  denied: 'auth.refresh_denied',
  loggedOut: 'auth.logout',
} as const;

export interface RefreshTokenConfig {
  ttlSeconds?: number;
  allowedRoles?: readonly UserRole[];
}

export interface RefreshTokenDeps {
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  generator: RefreshTokenGenerator;
  hasher: RefreshTokenHasher;
  config?: RefreshTokenConfig;
}

export interface IssuedRefreshTokenResult {
  refreshToken: string;
  refreshExpiresInSeconds: number;
  refreshTokenExpiresAt: string;
  user: AuthenticatedUser;
  terminalId: string;
}

function resolveTtlSeconds(config: RefreshTokenConfig | undefined): number {
  const ttlSeconds = config?.ttlSeconds ?? DEFAULT_REFRESH_TOKEN_TTL_SECONDS;
  if (
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < MIN_REFRESH_TOKEN_TTL_SECONDS ||
    ttlSeconds > MAX_REFRESH_TOKEN_TTL_SECONDS
  ) {
    throw new Error(
      `Refresh token TTL must be an integer between ${MIN_REFRESH_TOKEN_TTL_SECONDS} and ${MAX_REFRESH_TOKEN_TTL_SECONDS} seconds`,
    );
  }
  return ttlSeconds;
}

function toAuthenticatedUser(user: User): AuthenticatedUser {
  return {
    id: user.id,
    tenantId: user.tenantId,
    fullName: user.fullName,
    role: user.role,
    isActive: user.isActive,
  };
}

/**
 * Starts a cloud session family by issuing an opaque refresh token. Only the
 * SHA-256 hash is persisted; the raw token exists in memory just long enough
 * to be returned to the caller. The user is revalidated inside the transaction.
 */
export class IssueRefreshTokenUseCase {
  private readonly ttlSeconds: number;
  private readonly allowedRoles: readonly UserRole[];

  constructor(private readonly deps: RefreshTokenDeps) {
    this.ttlSeconds = resolveTtlSeconds(deps.config);
    this.allowedRoles = deps.config?.allowedRoles ?? POS_LOGIN_ROLES;
  }

  async execute(rawInput: IssueRefreshTokenInput): Promise<IssuedRefreshTokenResult> {
    const input = parseWithSchema(issueRefreshTokenInputSchema, rawInput);
    const rawToken = this.deps.generator.generate();
    const tokenHash = await this.deps.hasher.hash(rawToken);

    return this.deps.uow.transaction(async (repos) => {
      const actor = assertActiveUserWithRole(
        await repos.users.findById(input.tenantId, input.userId),
        this.allowedRoles,
      );
      const now = this.deps.clock.now();
      const nowIso = now.toISOString();
      const expiresAt = new Date(now.getTime() + this.ttlSeconds * 1000).toISOString();
      const id = this.deps.ids.next();
      const familyId = this.deps.ids.next();
      const record: RefreshToken = {
        id,
        tenantId: actor.tenantId,
        userId: actor.id,
        familyId,
        tokenHash,
        role: actor.role,
        terminalId: input.terminalId,
        issuedAt: nowIso,
        expiresAt,
        rotatedAt: null,
        revokedAt: null,
        revokedReason: null,
        replacedByTokenId: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      };
      await repos.refreshTokens.insert(record);
      return {
        refreshToken: rawToken,
        refreshExpiresInSeconds: this.ttlSeconds,
        refreshTokenExpiresAt: expiresAt,
        user: toAuthenticatedUser(actor),
        terminalId: input.terminalId,
      };
    });
  }
}

export interface RotateRefreshTokenResult extends IssuedRefreshTokenResult {}

type RotationOutcome =
  | { status: 'rotated'; result: RotateRefreshTokenResult }
  | { status: 'invalid' }
  | { status: 'expired' }
  | { status: 'reuse_detected' }
  | { status: 'denied'; code: 'USER_NOT_FOUND' | 'USER_INACTIVE' | 'FORBIDDEN_ROLE' };

/**
 * Rotates a refresh token atomically. Presenting a token that was already
 * rotated is treated as token replay: the whole family is revoked inside the
 * same committed transaction and the caller receives REFRESH_TOKEN_REUSED.
 * Error outcomes are thrown after commit so revocations and audit entries are
 * never rolled back by the error path.
 */
export class RotateRefreshTokenUseCase {
  private readonly ttlSeconds: number;
  private readonly allowedRoles: readonly UserRole[];

  constructor(private readonly deps: RefreshTokenDeps) {
    this.ttlSeconds = resolveTtlSeconds(deps.config);
    this.allowedRoles = deps.config?.allowedRoles ?? POS_LOGIN_ROLES;
  }

  async execute(rawInput: RefreshTokenInput): Promise<RotateRefreshTokenResult> {
    const input = parseWithSchema(refreshTokenInputSchema, rawInput);
    const presentedHash = await this.deps.hasher.hash(input.refreshToken);

    const outcome = await this.deps.uow.transaction<RotationOutcome>(async (repos) => {
      const existing = await repos.refreshTokens.findByTokenHash(presentedHash);
      if (!existing || existing.deletedAt !== null) return { status: 'invalid' };

      const now = this.deps.clock.now();
      const nowIso = now.toISOString();

      // A rotated token replayed later is the canonical reuse signal.
      if (existing.rotatedAt !== null) {
        await this.revokeReusedFamily(repos, existing, nowIso);
        return { status: 'reuse_detected' };
      }

      if (existing.revokedAt !== null) {
        return existing.revokedReason === 'TOKEN_EXPIRED' ? { status: 'expired' } : { status: 'invalid' };
      }

      if (Date.parse(existing.expiresAt) <= now.getTime()) {
        await repos.refreshTokens.revokeFamily(
          existing.tenantId,
          existing.familyId,
          nowIso,
          'TOKEN_EXPIRED',
          nowIso,
        );
        return { status: 'expired' };
      }

      const user = await repos.users.findById(existing.tenantId, existing.userId);
      const deniedCode = this.denialCodeFor(user);
      if (deniedCode) {
        await repos.refreshTokens.revokeFamily(
          existing.tenantId,
          existing.familyId,
          nowIso,
          'USER_DENIED',
          nowIso,
        );
        await repos.auditLogs.append({
          id: this.deps.ids.next(),
          tenantId: existing.tenantId,
          actorUserId: existing.userId,
          action: REFRESH_AUTH_ACTIONS.denied,
          entityType: 'user',
          entityId: existing.userId,
          metadataJson: JSON.stringify({
            familyId: existing.familyId,
            tokenId: existing.id,
            terminalId: existing.terminalId,
            reason: deniedCode,
          }),
          createdAt: nowIso,
        });
        return { status: 'denied', code: deniedCode };
      }

      const actor = user as User;
      const rawToken = this.deps.generator.generate();
      const tokenHash = await this.deps.hasher.hash(rawToken);
      const newTokenId = this.deps.ids.next();
      const expiresAt = new Date(now.getTime() + this.ttlSeconds * 1000).toISOString();

      await repos.refreshTokens.markRotated(existing.tenantId, existing.id, {
        rotatedAt: nowIso,
        revokedAt: nowIso,
        revokedReason: 'ROTATED',
        replacedByTokenId: newTokenId,
        updatedAt: nowIso,
      });
      await repos.refreshTokens.insert({
        id: newTokenId,
        tenantId: existing.tenantId,
        userId: existing.userId,
        familyId: existing.familyId,
        tokenHash,
        role: actor.role,
        terminalId: existing.terminalId,
        issuedAt: nowIso,
        expiresAt,
        rotatedAt: null,
        revokedAt: null,
        revokedReason: null,
        replacedByTokenId: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      });
      await repos.auditLogs.append({
        id: this.deps.ids.next(),
        tenantId: existing.tenantId,
        actorUserId: actor.id,
        action: REFRESH_AUTH_ACTIONS.rotated,
        entityType: 'user',
        entityId: actor.id,
        metadataJson: JSON.stringify({
          familyId: existing.familyId,
          previousTokenId: existing.id,
          tokenId: newTokenId,
          terminalId: existing.terminalId,
        }),
        createdAt: nowIso,
      });

      return {
        status: 'rotated',
        result: {
          refreshToken: rawToken,
          refreshExpiresInSeconds: this.ttlSeconds,
          refreshTokenExpiresAt: expiresAt,
          user: toAuthenticatedUser(actor),
          terminalId: existing.terminalId,
        },
      };
    });

    switch (outcome.status) {
      case 'rotated':
        return outcome.result;
      case 'reuse_detected':
        throw new DomainError(
          'REFRESH_TOKEN_REUSED',
          'Refresh token reuse detected; the session family has been revoked',
        );
      case 'expired':
        throw new DomainError('REFRESH_TOKEN_EXPIRED', 'Refresh token has expired');
      case 'denied':
        throw new DomainError(
          outcome.code,
          outcome.code === 'USER_INACTIVE'
            ? 'User is inactive and cannot refresh the session'
            : outcome.code === 'FORBIDDEN_ROLE'
              ? 'User role is not authorized for this action'
              : 'User was not found',
        );
      case 'invalid':
        throw new DomainError('REFRESH_TOKEN_INVALID', 'Refresh token is invalid or revoked');
    }
  }

  private denialCodeFor(user: User | null): 'USER_NOT_FOUND' | 'USER_INACTIVE' | 'FORBIDDEN_ROLE' | null {
    if (!user || user.deletedAt) return 'USER_NOT_FOUND';
    if (!user.isActive) return 'USER_INACTIVE';
    if (!this.allowedRoles.includes(user.role)) return 'FORBIDDEN_ROLE';
    return null;
  }

  private async revokeReusedFamily(
    repos: Repositories,
    existing: RefreshToken,
    nowIso: string,
  ): Promise<void> {
    await repos.refreshTokens.revokeFamily(
      existing.tenantId,
      existing.familyId,
      nowIso,
      'REUSE_DETECTED',
      nowIso,
    );
    await repos.auditLogs.append({
      id: this.deps.ids.next(),
      tenantId: existing.tenantId,
      actorUserId: existing.userId,
      action: REFRESH_AUTH_ACTIONS.reuseDetected,
      entityType: 'user',
      entityId: existing.userId,
      metadataJson: JSON.stringify({
        familyId: existing.familyId,
        tokenId: existing.id,
        terminalId: existing.terminalId,
      }),
      createdAt: nowIso,
    });
  }
}

/**
 * Revokes the whole refresh-token family on logout. Unknown tokens are a
 * silent no-op so the endpoint cannot be used to probe token validity.
 */
export class RevokeRefreshTokenUseCase {
  constructor(private readonly deps: RefreshTokenDeps) {}

  async execute(rawInput: RefreshTokenInput): Promise<void> {
    const input = parseWithSchema(refreshTokenInputSchema, rawInput);
    const tokenHash = await this.deps.hasher.hash(input.refreshToken);

    await this.deps.uow.transaction(async (repos) => {
      const existing = await repos.refreshTokens.findByTokenHash(tokenHash);
      if (!existing || existing.deletedAt !== null) return;

      const nowIso = this.deps.clock.now().toISOString();
      await repos.refreshTokens.revokeFamily(
        existing.tenantId,
        existing.familyId,
        nowIso,
        'LOGOUT',
        nowIso,
      );
      await repos.auditLogs.append({
        id: this.deps.ids.next(),
        tenantId: existing.tenantId,
        actorUserId: existing.userId,
        action: REFRESH_AUTH_ACTIONS.loggedOut,
        entityType: 'user',
        entityId: existing.userId,
        metadataJson: JSON.stringify({
          familyId: existing.familyId,
          tokenId: existing.id,
          terminalId: existing.terminalId,
        }),
        createdAt: nowIso,
      });
    });
  }
}
