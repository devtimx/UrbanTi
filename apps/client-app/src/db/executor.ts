export type SqlParam = string | number | null | Uint8Array;

export interface RunResult {
  rowsAffected: number;
}

export interface SqliteExecutor {
  /** Returns every row as an array of column values in SELECT order. */
  all(sql: string, params?: readonly unknown[]): Promise<unknown[][]>;
  get(sql: string, params?: readonly unknown[]): Promise<unknown[] | undefined>;
  run(sql: string, params?: readonly unknown[]): Promise<RunResult>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
}

function normalizeParam(value: unknown): SqlParam {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'string') return value;
  if (value instanceof Uint8Array) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return Number(value);
  return JSON.stringify(value);
}

export function normalizeParams(params: readonly unknown[] | undefined): SqlParam[] {
  return (params ?? []).map(normalizeParam);
}

/**
 * Serializes every statement over one connection and emulates SQLite's
 * BEGIN IMMEDIATE write lock in JS. While a transaction holds the queue,
 * nested executor calls run directly on the same connection instead of
 * deadlocking behind the queue.
 */
export abstract class QueuedSqliteExecutor implements SqliteExecutor {
  private queue: Promise<unknown> = Promise.resolve();
  private txActive = false;

  protected abstract rawAll(sql: string, params: SqlParam[]): Promise<unknown[][]>;
  protected abstract rawGet(sql: string, params: SqlParam[]): Promise<unknown[] | undefined>;
  protected abstract rawRun(sql: string, params: SqlParam[]): Promise<RunResult>;
  protected abstract rawExec(sql: string): Promise<void>;
  protected async afterWrite(): Promise<void> {}
  protected abstract rawClose(): Promise<void> | void;

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async all(sql: string, params?: readonly unknown[]): Promise<unknown[][]> {
    const normalized = normalizeParams(params);
    if (this.txActive) return this.rawAll(sql, normalized);
    return this.enqueue(() => this.rawAll(sql, normalized));
  }

  async get(sql: string, params?: readonly unknown[]): Promise<unknown[] | undefined> {
    const normalized = normalizeParams(params);
    if (this.txActive) return this.rawGet(sql, normalized);
    return this.enqueue(() => this.rawGet(sql, normalized));
  }

  async run(sql: string, params?: readonly unknown[]): Promise<RunResult> {
    const normalized = normalizeParams(params);
    if (this.txActive) return this.rawRun(sql, normalized);
    return this.enqueue(async () => {
      const result = await this.rawRun(sql, normalized);
      await this.afterWrite();
      return result;
    });
  }

  async exec(sql: string): Promise<void> {
    if (this.txActive) {
      await this.rawExec(sql);
      return;
    }
    await this.enqueue(async () => {
      await this.rawExec(sql);
      await this.afterWrite();
    });
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.txActive) return fn();
    return this.enqueue(async () => {
      await this.rawExec('BEGIN IMMEDIATE');
      this.txActive = true;
      try {
        const result = await fn();
        await this.rawExec('COMMIT');
        return result;
      } catch (error) {
        try {
          await this.rawExec('ROLLBACK');
        } catch {
          // The original error is more actionable than a rollback failure.
        }
        throw error;
      } finally {
        this.txActive = false;
        await this.afterWrite();
      }
    });
  }

  async close(): Promise<void> {
    await this.enqueue(async () => {
      await this.rawClose();
    });
  }
}
