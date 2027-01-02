import migration0000 from '../../../drizzle/0000_sturdy_bloodscream.sql?raw';
import migration0001 from '../../../drizzle/0001_smiling_brother_voodoo.sql?raw';
import migration0002 from '../../../drizzle/0002_pretty_surge.sql?raw';
import type { SqliteExecutor } from '../executor';

export interface SqliteMigration {
  id: string;
  sql: string;
}

/**
 * Migrations are generated exclusively with drizzle-kit and imported as raw
 * SQL so released migration files stay immutable. Split statements on the
 * drizzle-kit breakpoint marker and apply each inside one transaction.
 */
export const sqliteMigrations: SqliteMigration[] = [
  { id: '0000_sturdy_bloodscream', sql: migration0000 },
  { id: '0001_smiling_brother_voodoo', sql: migration0001 },
  { id: '0002_pretty_surge', sql: migration0002 },
];

export async function runSqliteMigrations(executor: SqliteExecutor): Promise<void> {
  await executor.exec(
    'CREATE TABLE IF NOT EXISTS "_urbanti_migrations" (id text PRIMARY KEY NOT NULL, applied_at text NOT NULL)',
  );

  for (const migration of sqliteMigrations) {
    const applied = await executor.get('SELECT id FROM "_urbanti_migrations" WHERE id = ? LIMIT 1', [migration.id]);
    if (applied) continue;

    const statements = migration.sql
      .split('--> statement-breakpoint')
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);

    await executor.transaction(async () => {
      for (const statement of statements) {
        await executor.exec(statement);
      }
      await executor.run('INSERT INTO "_urbanti_migrations" (id, applied_at) VALUES (?, ?)', [
        migration.id,
        new Date().toISOString(),
      ]);
    });
  }
}
