import type { Repositories, UnitOfWork } from '@urbanti/shared-domain';
import type { AppDatabase } from './client';
import type { SqliteExecutor } from './executor';
import { createDrizzleRepositories } from './repositories';

export class DrizzleUnitOfWork implements UnitOfWork {
  constructor(
    private readonly db: AppDatabase,
    private readonly executor: SqliteExecutor,
  ) {}

  private repositories(): Repositories {
    return createDrizzleRepositories(this.db);
  }

  transaction<T>(work: (repos: Repositories) => Promise<T>): Promise<T> {
    return this.executor.transaction(() => work(this.repositories()));
  }

  read<T>(work: (repos: Repositories) => Promise<T>): Promise<T> {
    return work(this.repositories());
  }
}
