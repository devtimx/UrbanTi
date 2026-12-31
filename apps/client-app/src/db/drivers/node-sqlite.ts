import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { QueuedSqliteExecutor } from '../executor';
import type { RunResult, SqlParam } from '../executor';

/**
 * Node's built-in SQLite driver used by integration tests and tooling.
 * Uses setReturnArrays so Drizzle's sqlite-proxy receives value arrays in
 * column order, matching SQLite Wasm and Tauri adapters.
 */
export class NodeSqliteExecutor extends QueuedSqliteExecutor {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  readonly filePath: string;

  constructor(filePath = ':memory:') {
    super();
    this.filePath = filePath;
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA foreign_keys = ON;');
  }

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      statement.setReturnArrays(true);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private bind(params: SqlParam[]): SQLInputValue[] {
    return params as SQLInputValue[];
  }

  protected async rawAll(sql: string, params: SqlParam[]): Promise<unknown[][]> {
    const statement = this.prepare(sql);
    return statement.all(...this.bind(params)) as unknown as unknown[][];
  }

  protected async rawGet(sql: string, params: SqlParam[]): Promise<unknown[] | undefined> {
    const statement = this.prepare(sql);
    return statement.get(...this.bind(params)) as unknown as unknown[] | undefined;
  }

  protected async rawRun(sql: string, params: SqlParam[]): Promise<RunResult> {
    const statement = this.prepare(sql);
    const result = statement.run(...this.bind(params));
    return { rowsAffected: Number(result.changes) };
  }

  protected async rawExec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  protected rawClose(): void {
    this.statements.clear();
    this.db.close();
  }
}
