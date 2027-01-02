import initSqlJs, { type BindParams, type Database, type SqlJsStatic } from 'sql.js';
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url';
import { QueuedSqliteExecutor, assertSqliteHeader } from '../executor';
import type { RunResult, SqlParam } from '../executor';

let sqlJsPromise: Promise<SqlJsStatic> | null = null;

function isNodeRuntime(): boolean {
  return typeof process !== 'undefined' && Boolean(process.versions?.node) && typeof window === 'undefined';
}

/** Loads SQLite Wasm once per runtime; Node resolves the wasm next to the module, browsers use Vite's URL. */
export function loadSqlJs(): Promise<SqlJsStatic> {
  if (!sqlJsPromise) {
    sqlJsPromise = isNodeRuntime()
      ? initSqlJs()
      : initSqlJs({ locateFile: (file) => (file.endsWith('.wasm') ? wasmUrl : file) });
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
 */
export class SqlJsExecutor extends QueuedSqliteExecutor {
  private db: Database;
  private readonly SQL: SqlJsStatic;
  private readonly onChange?: (bytes: Uint8Array) => Promise<void> | void;

  private constructor(
    SQL: SqlJsStatic,
    db: Database,
    onChange?: (bytes: Uint8Array) => Promise<void> | void,
  ) {
    super();
    this.SQL = SQL;
    this.db = db;
    this.onChange = onChange;
  }

  static async create(options: SqlJsExecutorOptions = {}): Promise<SqlJsExecutor> {
    const SQL = await loadSqlJs();
    const db = options.data ? new SQL.Database(options.data) : new SQL.Database();
    db.exec('PRAGMA foreign_keys = ON;');
    return new SqlJsExecutor(SQL, db, options.onChange);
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

  protected async rawExportDatabase(): Promise<Uint8Array> {
    return this.db.export();
  }

  protected async rawReplaceDatabase(bytes: Uint8Array): Promise<void> {
    assertSqliteHeader(bytes);
    const next = new this.SQL.Database(bytes);
    next.exec('PRAGMA foreign_keys = ON;');
    const previous = this.db;
    this.db = next;
    try {
      previous.close();
    } catch {
      // The replacement is already active; a close failure of the old handle is harmless.
    }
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
