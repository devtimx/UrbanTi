import { sql } from 'drizzle-orm';
import type { Repositories, UnitOfWork } from '@urbanti/shared-domain';
import type { PostgresDatabase } from './client';
import { createPostgresRepositories } from './repositories';
import { withTransientRetry, type TransientRetryOptions } from './transient-retry';

export interface PostgresUnitOfWorkOptions {
  /** Abort lock waits (e.g. a stuck seat/trip row) instead of hanging the request. */
  lockTimeoutMs?: number;
  /** Abort runaway statements inside a transaction. */
  statementTimeoutMs?: number;
  retry?: TransientRetryOptions;
}

/**
 * Builds the PostgreSQL UnitOfWork. Each transaction applies bounded lock and
 * statement timeouts with `SET LOCAL` semantics (via `set_config(..., true)`)
 * using bound parameters, and retries atomically on transient serialization,
 * deadlock or lock-timeout errors.
 */
export function createPostgresUnitOfWork(
  db: PostgresDatabase,
  options: PostgresUnitOfWorkOptions = {},
): UnitOfWork {
  const lockTimeoutMs = Math.max(50, Math.floor(options.lockTimeoutMs ?? 2_000));
  const statementTimeoutMs = Math.max(500, Math.floor(options.statementTimeoutMs ?? 10_000));

  return {
    transaction<T>(work: (repos: Repositories) => Promise<T>): Promise<T> {
      return withTransientRetry(
        () =>
          db.transaction(async (tx) => {
            await tx.execute(
              sql`select set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true), set_config('statement_timeout', ${`${statementTimeoutMs}ms`}, true)`,
            );
            return work(
              createPostgresRepositories(tx as Parameters<typeof createPostgresRepositories>[0], {
                lockTrips: true,
                lockRefreshTokens: true,
              }),
            );
          }),
        options.retry,
      );
    },
    read<T>(work: (repos: Repositories) => Promise<T>): Promise<T> {
      return work(createPostgresRepositories(db));
    },
  };
}
