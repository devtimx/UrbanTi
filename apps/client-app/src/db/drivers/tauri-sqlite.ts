import { QueuedSqliteExecutor } from '../executor';
import type { RunResult, SqlParam } from '../executor';

interface TauriSqlDatabase {
  select<T>(query: string, bindValues?: unknown[]): Promise<T>;
  execute(query: string, bindValues?: unknown[]): Promise<{ rowsAffected?: number }>;
  close(): Promise<boolean>;
}

function toRowArray(row: unknown): unknown[] {
  if (Array.isArray(row)) return row;
  if (row && typeof row === 'object') return Object.values(row as Record<string, unknown>);
  return [row];
}

/**
 * Native SQLite adapter for Desktop/Mobile using @tauri-apps/plugin-sql
 * against the local urbanti.sqlite file. Returns positional value arrays so
 * the same Drizzle sqlite-proxy client works across all platforms.
 */
export class TauriSqliteExecutor extends QueuedSqliteExecutor {
  private constructor(private readonly db: TauriSqlDatabase) {
    super();
  }

  static async create(databaseUrl = 'sqlite:urbanti.sqlite'): Promise<TauriSqliteExecutor> {
    const module = await import('@tauri-apps/plugin-sql');
    const db = await module.default.load(databaseUrl);
    await db.execute('PRAGMA foreign_keys = ON;');
    return new TauriSqliteExecutor(db as unknown as TauriSqlDatabase);
  }

  protected async rawAll(sql: string, params: SqlParam[]): Promise<unknown[][]> {
    const rows = await this.db.select<unknown[]>(sql, params);
    return (Array.isArray(rows) ? rows : []).map(toRowArray);
  }

  protected async rawGet(sql: string, params: SqlParam[]): Promise<unknown[] | undefined> {
    const rows = await this.rawAll(sql, params);
    return rows[0];
  }

  protected async rawRun(sql: string, params: SqlParam[]): Promise<RunResult> {
    const result = await this.db.execute(sql, params);
    return { rowsAffected: result.rowsAffected ?? 0 };
  }

  protected async rawExec(sql: string): Promise<void> {
    await this.db.execute(sql);
  }

  protected async rawClose(): Promise<void> {
    await this.db.close();
  }
}
