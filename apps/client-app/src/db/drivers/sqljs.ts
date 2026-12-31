import initSqlJs, { type BindParams, type Database, type SqlJsStatic } from 'sql.js';
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url';
import { QueuedSqliteExecutor } from '../executor';
import type { RunResult, SqlParam } from '../executor';

let sqlJsPromise: Promise<SqlJsStatic> | null = null;

function loadSqlJs(): Promise<SqlJsStatic> {
  if (!sqlJsPromise) {
    sqlJsPromise = initSqlJs({ locateFile: (file) => (file.endsWith('.wasm') ? wasmUrl : file) });
  }
  return sqlJsPromise;
}

export interface SqlJsExecutorOptions {
  /** Existing database bytes loaded from IndexedDB (OPFS-backed persistence). */
  data?: Uint8Array | null;
  /** Called after committed writes with a fresh database snapshot. */
  onChange?: (bytes: Uint8Array) => Promise<void> | void;
}

/**
 * SQLite Wasm driver for the Web PWA. sql.js keeps the database in memory
 * and every committed write is exported to IndexedDB for offline durability.
 * (PowerSync's OPFS-backed SQLite takes over in Phase 2 sync integration.)
 */
export class SqlJsExecutor extends QueuedSqliteExecutor {
  private constructor(
    private readonly db: Database,
    private readonly onChange?: (bytes: Uint8Array) => Promise<void> | void,
  ) {
    super();
  }

  static async create(options: SqlJsExecutorOptions = {}): Promise<SqlJsExecutor> {
    const SQL = await loadSqlJs();
    const db = options.data ? new SQL.Database(options.data) : new SQL.Database();
    db.exec('PRAGMA foreign_keys = ON;');
    return new SqlJsExecutor(db, options.onChange);
  }

  protected async rawAll(sql: string, params: SqlParam[]): Promise<unknown[][]> {
    const statement = this.db.prepare(sql);
    try {
      if (params.length > 0) statement.bind(params as unknown as BindParams);
      const rows: unknown[][] = [];
      while (statement.step()) {
        rows.push(statement.get() as unknown[]);
      }
      return rows;
    } finally {
      statement.free();
    }
  }

  protected async rawGet(sql: string, params: SqlParam[]): Promise<unknown[] | undefined> {
    const rows = await this.rawAll(sql, params);
    return rows[0];
  }

  protected async rawRun(sql: string, params: SqlParam[]): Promise<RunResult> {
    this.db.run(sql, params as unknown as BindParams);
    return { rowsAffected: this.db.getRowsModified() };
  }

  protected override async rawExec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  protected override async afterWrite(): Promise<void> {
    if (this.onChange) {
      await this.onChange(this.db.export());
    }
  }

  protected rawClose(): void {
    this.db.close();
  }
}
