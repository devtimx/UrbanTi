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
  } = parsed.data;

  if (NODE_ENV === 'production' && !DATABASE_URL) {
    throw new Error('Configuracion invalida: DATABASE_URL es obligatoria en produccion');
  }
  if (DATABASE_URL && (!JWT_SECRET || !QR_SIGNING_SECRET)) {
    throw new Error(
      'Configuracion invalida: JWT_SECRET y QR_SIGNING_SECRET son obligatorias cuando DATABASE_URL esta configurada',
    );
  }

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
  };
}
