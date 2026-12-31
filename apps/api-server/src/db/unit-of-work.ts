import type { Repositories, UnitOfWork } from '@urbanti/shared-domain';
import type { PostgresDatabase } from './client';
import { createPostgresRepositories } from './repositories';

export function createPostgresUnitOfWork(db: PostgresDatabase): UnitOfWork {
  return {
    transaction<T>(work: (repos: Repositories) => Promise<T>): Promise<T> {
      return db.transaction(async (tx) =>
        work(
          createPostgresRepositories(tx as Parameters<typeof createPostgresRepositories>[0], {
            lockTrips: true,
            lockRefreshTokens: true,
          }),
        ),
      );
    },
    read<T>(work: (repos: Repositories) => Promise<T>): Promise<T> {
      return work(createPostgresRepositories(db));
    },
  };
}
