import { randomUUID } from 'node:crypto';
import { jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import { terminalIdSchema, USER_ROLES, type UserRole } from '@urbanti/shared-domain';

export const ACCESS_TOKEN_ALG = 'HS256' as const;

export interface AccessTokenServiceConfig {
  secret: string;
  issuer?: string;
  audience?: string;
  ttlSeconds?: number;
  now?: () => Date;
}

export interface AccessTokenInput {
  userId: string;
  tenantId: string;
  role: UserRole;
  terminalId: string;
}

export interface AccessTokenClaims {
  userId: string;
  tenantId: string;
  role: UserRole;
  terminalId: string;
  issuedAt: string;
  expiresAt: string;
  tokenId: string;
}

export interface IssuedAccessToken {
  token: string;
  expiresInSeconds: number;
  expiresAt: string;
}

export interface AccessTokenService {
  issue(input: AccessTokenInput): Promise<IssuedAccessToken>;
  verify(token: string): Promise<AccessTokenClaims>;
}

const claimsSchema = z
  .object({
    sub: z.string().trim().min(1).max(128),
    tid: z.string().trim().min(1).max(128),
    /** PowerSync reads the tenant from `tenant_id`; both claims must agree. */
    tenant_id: z.string().trim().min(1).max(128),
    role: z.enum(USER_ROLES),
    terminalId: terminalIdSchema,
    jti: z.string().trim().min(1).max(128),
    iat: z.number().int(),
    exp: z.number().int(),
  })
  .refine((claims) => claims.tid === claims.tenant_id, {
    message: 'tid and tenant_id claims must match',
    path: ['tenant_id'],
  });

function toIso(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString();
}

/**
 * Issues and verifies short-lived HS256 access tokens. The tenant, role and
 * terminal are signed into the token so the API never trusts a client-supplied
 * tenant_id or role; handlers still re-validate the actor inside use cases.
 */
export function createAccessTokenService(config: AccessTokenServiceConfig): AccessTokenService {
  const secretBytes = Buffer.from(config.secret, 'utf8');
  if (secretBytes.length < 32) {
    throw new Error('JWT signing secret must be at least 32 bytes');
  }
  const issuer = config.issuer ?? 'urbanti-api';
  const audience = config.audience ?? 'urbanti';
  const ttlSeconds = config.ttlSeconds ?? 3600;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 43_200) {
    throw new Error('Access token TTL must be an integer between 60 and 43200 seconds');
  }
  const clock = config.now ?? (() => new Date());

  return {
    async issue(input: AccessTokenInput): Promise<IssuedAccessToken> {
      const now = clock();
      const issuedAt = Math.floor(now.getTime() / 1000);
      const expiresAt = issuedAt + ttlSeconds;
      const token = await new SignJWT({
        tid: input.tenantId,
        tenant_id: input.tenantId,
        role: input.role,
        terminalId: input.terminalId,
      })
        .setProtectedHeader({ alg: ACCESS_TOKEN_ALG, typ: 'JWT' })
        .setSubject(input.userId)
        .setIssuer(issuer)
        .setAudience(audience)
        .setJti(randomUUID())
        .setIssuedAt(issuedAt)
        .setExpirationTime(expiresAt)
        .sign(secretBytes);
      return { token, expiresInSeconds: ttlSeconds, expiresAt: toIso(expiresAt) };
    },

    async verify(token: string): Promise<AccessTokenClaims> {
      const { payload } = await jwtVerify(token, secretBytes, {
        algorithms: [ACCESS_TOKEN_ALG],
        issuer,
        audience,
        currentDate: clock(),
      });
      const parsed = claimsSchema.parse(payload);
      return {
        userId: parsed.sub,
        tenantId: parsed.tid,
        role: parsed.role,
        terminalId: parsed.terminalId,
        tokenId: parsed.jti,
        issuedAt: toIso(parsed.iat),
        expiresAt: toIso(parsed.exp),
      };
    },
  };
}
