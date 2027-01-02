import { describe, expect, it } from 'vitest';
import { loadConfig, parseBranchApiKeys } from '../src/config';

const JWT_SECRET = 'test-jwt-secret-0123456789abcdef-0123456789';
const QR_SECRET = 'test-qr-secret-0123456789abcdef-0123456789';
const BRANCH_KEY_SUC_01 = 'branch-key-suc-01-0123456789abcdef';
const BRANCH_KEY_SUC_02 = 'branch-key-suc-02-0123456789abcdef';

describe('loadConfig', () => {
  it('uses safe defaults for local development', () => {
    expect(loadConfig({})).toEqual({
      nodeEnv: 'development',
      host: '127.0.0.1',
      port: 3000,
      databaseUrl: undefined,
      jwtSecret: undefined,
      qrSigningSecret: undefined,
      jwtIssuer: 'urbanti-api',
      jwtAudience: 'urbanti',
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 2_592_000,
      dbLockTimeoutMs: 2_000,
      dbStatementTimeoutMs: 10_000,
      branchApiKeys: {},
    });
  });

  it('parses an explicit production configuration', () => {
    const config = loadConfig({
      NODE_ENV: 'production',
      HOST: '0.0.0.0',
      PORT: '8080',
      DATABASE_URL: 'postgresql://urbanti:secret@db.internal:5432/urbanti',
      JWT_SECRET,
      QR_SIGNING_SECRET: QR_SECRET,
      JWT_ISSUER: 'urbanti-prod',
      JWT_AUDIENCE: 'urbanti-desktop',
      ACCESS_TOKEN_TTL_SECONDS: '900',
      REFRESH_TOKEN_TTL_SECONDS: '86400',
      DB_LOCK_TIMEOUT_MS: '1500',
      DB_STATEMENT_TIMEOUT_MS: '8000',
      BRANCH_API_KEYS: `SUC-01=${BRANCH_KEY_SUC_01}, SUC-02=${BRANCH_KEY_SUC_02}`,
    });
    expect(config).toEqual({
      nodeEnv: 'production',
      host: '0.0.0.0',
      port: 8080,
      databaseUrl: 'postgresql://urbanti:secret@db.internal:5432/urbanti',
      jwtSecret: JWT_SECRET,
      qrSigningSecret: QR_SECRET,
      jwtIssuer: 'urbanti-prod',
      jwtAudience: 'urbanti-desktop',
      accessTokenTtlSeconds: 900,
      refreshTokenTtlSeconds: 86400,
      dbLockTimeoutMs: 1500,
      dbStatementTimeoutMs: 8000,
      branchApiKeys: { 'SUC-01': BRANCH_KEY_SUC_01, 'SUC-02': BRANCH_KEY_SUC_02 },
    });
  });

  it('treats an empty BRANCH_API_KEYS as disabled and rejects malformed entries without leaking keys', () => {
    expect(parseBranchApiKeys(undefined)).toEqual({});
    expect(parseBranchApiKeys('')).toEqual({});
    expect(parseBranchApiKeys('   ')).toEqual({});

    expect(() => parseBranchApiKeys(`SUC-01=${BRANCH_KEY_SUC_01},`)).toThrow(/entrada vacia/);
    expect(() => parseBranchApiKeys('SUC-01')).toThrow(/formato SUC-01=/);
    expect(() => parseBranchApiKeys('bad=abcdefghijklmnopqrstuvwxyz')).toThrow(/codigo de sucursal invalido/);
    expect(() => parseBranchApiKeys('SUC-01=short')).toThrow(/16 a 128 caracteres/);

    const leakedKey = 'too-short-secret-key';
    try {
      parseBranchApiKeys(`SUC-01=${leakedKey}`);
      throw new Error('expected parseBranchApiKeys to throw');
    } catch (error) {
      expect((error as Error).message).not.toContain(leakedKey);
    }

    expect(() =>
      parseBranchApiKeys(`SUC-01=${BRANCH_KEY_SUC_01},SUC-01=${BRANCH_KEY_SUC_02}`),
    ).toThrow(/duplica la sucursal SUC-01/);
  });

  it('rejects out-of-range ports and token TTLs', () => {
    expect(() => loadConfig({ PORT: '70000' })).toThrow(/PORT/);
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(/PORT/);
    expect(() => loadConfig({ ACCESS_TOKEN_TTL_SECONDS: '30' })).toThrow(/ACCESS_TOKEN_TTL_SECONDS/);
    expect(() => loadConfig({ ACCESS_TOKEN_TTL_SECONDS: '999999' })).toThrow(/ACCESS_TOKEN_TTL_SECONDS/);
    expect(() => loadConfig({ REFRESH_TOKEN_TTL_SECONDS: '60' })).toThrow(/REFRESH_TOKEN_TTL_SECONDS/);
    expect(() => loadConfig({ REFRESH_TOKEN_TTL_SECONDS: '99999999' })).toThrow(/REFRESH_TOKEN_TTL_SECONDS/);
    expect(() => loadConfig({ REFRESH_TOKEN_TTL_SECONDS: 'abc' })).toThrow(/REFRESH_TOKEN_TTL_SECONDS/);
    expect(() => loadConfig({ DB_LOCK_TIMEOUT_MS: '10' })).toThrow(/DB_LOCK_TIMEOUT_MS/);
    expect(() => loadConfig({ DB_STATEMENT_TIMEOUT_MS: '100' })).toThrow(/DB_STATEMENT_TIMEOUT_MS/);
  });

  it('requires DATABASE_URL in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', JWT_SECRET, QR_SIGNING_SECRET: QR_SECRET })).toThrow(
      /DATABASE_URL es obligatoria/,
    );
  });

  it('requires both signing secrets when DATABASE_URL is configured', () => {
    expect(() =>
      loadConfig({ DATABASE_URL: 'postgresql://urbanti:secret@localhost:5432/urbanti' }),
    ).toThrow(/JWT_SECRET y QR_SIGNING_SECRET son obligatorias/);
    expect(() =>
      loadConfig({
        DATABASE_URL: 'postgresql://urbanti:secret@localhost:5432/urbanti',
        JWT_SECRET,
      }),
    ).toThrow(/QR_SIGNING_SECRET/);
  });

  it('rejects weak signing secrets without echoing them', () => {
    const weakSecret = 'short-secret-value';
    const attempt = () => loadConfig({ JWT_SECRET: weakSecret, QR_SIGNING_SECRET: QR_SECRET });
    expect(attempt).toThrow(/JWT_SECRET/);
    try {
      attempt();
    } catch (error) {
      expect((error as Error).message).not.toContain(weakSecret);
    }
  });

  it('rejects non-postgres URLs without echoing credentials', () => {
    const attempt = () =>
      loadConfig({
        DATABASE_URL: 'http://admin:super-secret@example.com/db',
        JWT_SECRET,
        QR_SIGNING_SECRET: QR_SECRET,
      });
    expect(attempt).toThrow(/DATABASE_URL debe ser una URL postgres/);
    try {
      attempt();
    } catch (error) {
      expect((error as Error).message).not.toContain('super-secret');
    }
  });
});
