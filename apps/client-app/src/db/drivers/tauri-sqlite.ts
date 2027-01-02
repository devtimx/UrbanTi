import { invoke } from '@tauri-apps/api/core';
import { QueuedSqliteExecutor, assertSqliteHeader } from '../executor';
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
  private db: TauriSqlDatabase;

  private constructor(
    private readonly databaseUrl: string,
    db: TauriSqlDatabase,
  ) {
    super();
    this.db = db;
  }

  private static async openHandle(databaseUrl: string): Promise<TauriSqlDatabase> {
    const module = await import('@tauri-apps/plugin-sql');
    const db = await module.default.load(databaseUrl);
    await db.execute('PRAGMA foreign_keys = ON;');
    return db as unknown as TauriSqlDatabase;
  }

  static async create(databaseUrl = 'sqlite:urbanti.sqlite'): Promise<TauriSqliteExecutor> {
    const db = await TauriSqliteExecutor.openHandle(databaseUrl);
    return new TauriSqliteExecutor(databaseUrl, db);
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

  protected async rawExportDatabase(): Promise<Uint8Array> {
    const path = await invoke<string>('prepare_snapshot_path');
    await this.db.execute('VACUUM INTO ?', [path]);
    const data = await invoke<number[]>('read_database_snapshot', { path });
    return new Uint8Array(data);
  }

  protected async rawReplaceDatabase(bytes: Uint8Array): Promise<void> {
    assertSqliteHeader(bytes);
    await this.db.close();
    try {
      await invoke('replace_local_database', { bytes: Array.from(bytes) });
    } catch (error) {
      // Reopen the previous database so the terminal keeps operating offline.
      this.db = await TauriSqliteExecutor.openHandle(this.databaseUrl);
      throw error;
    }
    this.db = await TauriSqliteExecutor.openHandle(this.databaseUrl);
  }

  protected async rawClose(): Promise<void> {
    await this.db.close();
  }
}
