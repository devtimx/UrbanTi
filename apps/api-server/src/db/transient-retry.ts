/**
 * PostgreSQL serialization/deadlock/lock-timeout errors are safe to retry
 * because the transaction was rolled back atomically. Retrying the whole unit
 * of work prevents transient multi-branch contention from surfacing as a 500.
 */
const TRANSIENT_POSTGRES_CODES = new Set(['40001', '40P01', '55P03']);

export interface TransientRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate = error as { code?: unknown; cause?: unknown };
  if (typeof candidate.code === 'string') return candidate.code;
  if (candidate.cause && candidate.cause !== error) return errorCode(candidate.cause);
  return undefined;
}

export function isTransientPostgresError(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && TRANSIENT_POSTGRES_CODES.has(code);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withTransientRetry<T>(
  operation: () => Promise<T>,
  options: TransientRetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? 3, 10));
  const baseDelayMs = Math.max(0, Math.min(options.baseDelayMs ?? 25, 5_000));
  const sleep = options.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isTransientPostgresError(error)) throw error;
      await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
  }
  throw lastError;
}
