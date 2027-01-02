import { randomUUID } from 'node:crypto';
import { copyFile, readFile, rm, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { QueuedSqliteExecutor, assertSqliteHeader, hasSqliteHeader } from '../executor';
import type { RunResult, SqlParam } from '../executor';

/**
 * Node's built-in SQLite driver used by integration tests and tooling.
 * Uses setReturnArrays so Drizzle's sqlite-proxy receives value arrays in
 * column order, matching SQLite Wasm and Tauri adapters.
 */
export class NodeSqliteExecutor extends QueuedSqliteExecutor {
  private db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private readonly databasePath: string;
  /** Temporary backing file created when an in-memory DB is replaced with a snapshot. */
  private backingPath: string | null = null;
  readonly filePath: string;

  constructor(filePath = ':memory:') {
    super();
    this.filePath = filePath;
    this.databasePath = filePath;
    this.db = this.open(filePath);
  }

  private open(path: string): DatabaseSync {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys = ON;');
    return db;
  }

  private resetStatements(): void {
    this.statements.clear();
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

  protected async rawExportDatabase(): Promise<Uint8Array> {
    const target = join(tmpdir(), `urbanti-export-${randomUUID()}.sqlite`);
    try {
      const escaped = target.replace(/'/g, "''");
      this.db.exec(`VACUUM INTO '${escaped}'`);
      const bytes = new Uint8Array(await readFile(target));
      if (!hasSqliteHeader(bytes)) {
        throw new Error('La copia generada de la base local no es una base SQLite válida');
      }
      return bytes;
    } finally {
      await rm(target, { force: true }).catch(() => undefined);
    }
  }

  protected async rawReplaceDatabase(bytes: Uint8Array): Promise<void> {
    assertSqliteHeader(bytes);

    if (this.databasePath === ':memory:') {
      const nextBacking = join(tmpdir(), `urbanti-memory-${randomUUID()}.sqlite`);
      await writeFile(nextBacking, bytes);
      try {
        const nextDb = this.open(nextBacking);
        this.resetStatements();
        this.db.close();
        if (this.backingPath) await rm(this.backingPath, { force: true }).catch(() => undefined);
        this.backingPath = nextBacking;
        this.db = nextDb;
      } catch (error) {
        await rm(nextBacking, { force: true }).catch(() => undefined);
        throw error;
      }
      return;
    }

    const suffix = randomUUID();
    const tempNew = join(dirname(this.databasePath), `.urbanti-restore-new-${suffix}.tmp`);
    const backup = join(dirname(this.databasePath), `.urbanti-restore-old-${suffix}.tmp`);
    await writeFile(tempNew, bytes);
    let hadOriginal = false;
    try {
      await copyFile(this.databasePath, backup);
      hadOriginal = true;
    } catch {
      hadOriginal = false;
    }

    this.resetStatements();
    this.db.close();
    try {
      await rm(this.databasePath, { force: true });
      await rename(tempNew, this.databasePath);
      this.db = this.open(this.databasePath);
    } catch (error) {
      if (hadOriginal) {
        await copyFile(backup, this.databasePath).catch(() => undefined);
      }
      this.db = this.open(this.databasePath);
      await rm(tempNew, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      await rm(backup, { force: true }).catch(() => undefined);
    }
  }

  protected rawClose(): void {
    this.resetStatements();
    this.db.close();
    if (this.backingPath) {
      const path = this.backingPath;
      this.backingPath = null;
      void rm(path, { force: true }).catch(() => undefined);
    }
  }
}
