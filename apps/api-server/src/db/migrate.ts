import { pathToFileURL } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { createPostgresClient } from './client';

export async function runPostgresMigrations(pool: Pool, migrationsFolder = './drizzle'): Promise<void> {
  const db = createPostgresClient(pool);
  await migrate(db, { migrationsFolder });
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL es obligatoria para ejecutar migraciones');
  }
  const pool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 10_000 });
  try {
    await runPostgresMigrations(pool, process.env.MIGRATIONS_FOLDER ?? './drizzle');
    console.log('[urbanti-api] migraciones PostgreSQL aplicadas');
  } finally {
    await pool.end();
  }
}

const entryPath = process.argv[1];
const invokedDirectly = entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href;
if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error('[urbanti-api] no se pudieron aplicar las migraciones', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
