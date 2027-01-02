import { z } from 'zod';

const postgresUrl = z
  .string()
  .trim()
  .min(1, 'DATABASE_URL no puede estar vacia')
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'postgres:' || url.protocol === 'postgresql:';
    } catch {
      return false;
    }
  }, 'DATABASE_URL debe ser una URL postgres:// o postgresql:// valida');

const secretSchema = z
  .string()
  .trim()
  .min(32, 'debe tener al menos 32 caracteres');

const BRANCH_API_KEY_PATTERN = /^[A-Za-z0-9._~-]{16,128}$/;
const BRANCH_CODE_PATTERN = /^[A-Z0-9][A-Z0-9-]{1,11}$/;

/**
 * Parses `BRANCH_API_KEYS` (for example `SUC-01=<key>,SUC-02=<key>`). Values
 * are never echoed in error messages so misconfiguration cannot leak secrets.
 */
export function parseBranchApiKeys(raw: string | undefined): Record<string, string> {
  const trimmed = raw?.trim();
  if (!trimmed) return {};
  const keys: Record<string, string> = {};
  for (const entry of trimmed.split(',')) {
    const pair = entry.trim();
    if (!pair) {
      throw new Error('Configuracion invalida: BRANCH_API_KEYS contiene una entrada vacia');
    }
    const separator = pair.indexOf('=');
    if (separator <= 0) {
      throw new Error('Configuracion invalida: BRANCH_API_KEYS debe usar el formato SUC-01=<clave>');
    }
    const code = pair.slice(0, separator).trim();
    const key = pair.slice(separator + 1).trim();
    if (!BRANCH_CODE_PATTERN.test(code)) {
      throw new Error('Configuracion invalida: BRANCH_API_KEYS contiene un codigo de sucursal invalido');
    }
    if (!BRANCH_API_KEY_PATTERN.test(key)) {
      throw new Error(
        `Configuracion invalida: BRANCH_API_KEYS requiere una clave de 16 a 128 caracteres seguros para ${code}`,
      );
    }
    if (code in keys) {
      throw new Error(`Configuracion invalida: BRANCH_API_KEYS duplica la sucursal ${code}`);
    }
    keys[code] = key;
  }
  return keys;
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: postgresUrl.optional(),
  JWT_SECRET: secretSchema.optional(),
  QR_SIGNING_SECRET: secretSchema.optional(),
  JWT_ISSUER: z.string().trim().min(1).max(200).default('urbanti-api'),
  JWT_AUDIENCE: z.string().trim().min(1).max(200).default('urbanti'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(43_200).default(3600),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().min(300).max(7_776_000).default(2_592_000),
  DB_LOCK_TIMEOUT_MS: z.coerce.number().int().min(50).max(60_000).default(2_000),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(500).max(120_000).default(10_000),
  BRANCH_API_KEYS: z.string().max(8192).optional(),
});

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  host: string;
  port: number;
  databaseUrl: string | undefined;
  jwtSecret: string | undefined;
  qrSigningSecret: string | undefined;
  jwtIssuer: string;
  jwtAudience: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  dbLockTimeoutMs: number;
  dbStatementTimeoutMs: number;
  /** Optional per-branch API keys required by `/api/sync/*` when non-empty. */
  branchApiKeys: Record<string, string>;
}

/**
 * Parses and validates runtime configuration. Fails fast with a sanitized
 * message (never echoes secret values) so misconfiguration never boots a
 * half-working API server. When PostgreSQL is configured, both signing secrets
 * are mandatory because auth/sync routes are mounted together with the DB.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse({
    NODE_ENV: env.NODE_ENV,
    HOST: env.HOST,
    PORT: env.PORT,
    DATABASE_URL: env.DATABASE_URL,
    JWT_SECRET: env.JWT_SECRET,
    QR_SIGNING_SECRET: env.QR_SIGNING_SECRET,
    JWT_ISSUER: env.JWT_ISSUER,
    JWT_AUDIENCE: env.JWT_AUDIENCE,
    ACCESS_TOKEN_TTL_SECONDS: env.ACCESS_TOKEN_TTL_SECONDS,
    REFRESH_TOKEN_TTL_SECONDS: env.REFRESH_TOKEN_TTL_SECONDS,
    DB_LOCK_TIMEOUT_MS: env.DB_LOCK_TIMEOUT_MS,
    DB_STATEMENT_TIMEOUT_MS: env.DB_STATEMENT_TIMEOUT_MS,
    BRANCH_API_KEYS: env.BRANCH_API_KEYS,
  });

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Configuracion invalida: ${issues}`);
  }

  const {
    NODE_ENV,
    HOST,
    PORT,
    DATABASE_URL,
    JWT_SECRET,
    QR_SIGNING_SECRET,
    JWT_ISSUER,
    JWT_AUDIENCE,
    ACCESS_TOKEN_TTL_SECONDS,
    REFRESH_TOKEN_TTL_SECONDS,
    DB_LOCK_TIMEOUT_MS,
    DB_STATEMENT_TIMEOUT_MS,
    BRANCH_API_KEYS,
  } = parsed.data;

  if (NODE_ENV === 'production' && !DATABASE_URL) {
    throw new Error('Configuracion invalida: DATABASE_URL es obligatoria en produccion');
  }
  if (DATABASE_URL && (!JWT_SECRET || !QR_SIGNING_SECRET)) {
    throw new Error(
      'Configuracion invalida: JWT_SECRET y QR_SIGNING_SECRET son obligatorias cuando DATABASE_URL esta configurada',
    );
  }
  const branchApiKeys = parseBranchApiKeys(BRANCH_API_KEYS);

  return {
    nodeEnv: NODE_ENV,
    host: HOST,
    port: PORT,
    databaseUrl: DATABASE_URL,
    jwtSecret: JWT_SECRET,
    qrSigningSecret: QR_SIGNING_SECRET,
    jwtIssuer: JWT_ISSUER,
    jwtAudience: JWT_AUDIENCE,
    accessTokenTtlSeconds: ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtlSeconds: REFRESH_TOKEN_TTL_SECONDS,
    dbLockTimeoutMs: DB_LOCK_TIMEOUT_MS,
    dbStatementTimeoutMs: DB_STATEMENT_TIMEOUT_MS,
    branchApiKeys,
  };
}
