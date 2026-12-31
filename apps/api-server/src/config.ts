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

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: postgresUrl.optional(),
});

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  host: string;
  port: number;
  databaseUrl: string | undefined;
}

/**
 * Parses and validates runtime configuration. Fails fast with a sanitized
 * message (never echoes secret values) so misconfiguration never boots a
 * half-working API server.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse({
    NODE_ENV: env.NODE_ENV,
    HOST: env.HOST,
    PORT: env.PORT,
    DATABASE_URL: env.DATABASE_URL,
  });

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Configuracion invalida: ${issues}`);
  }

  const { NODE_ENV, HOST, PORT, DATABASE_URL } = parsed.data;
  if (NODE_ENV === 'production' && !DATABASE_URL) {
    throw new Error('Configuracion invalida: DATABASE_URL es obligatoria en produccion');
  }

  return {
    nodeEnv: NODE_ENV,
    host: HOST,
    port: PORT,
    databaseUrl: DATABASE_URL,
  };
}
