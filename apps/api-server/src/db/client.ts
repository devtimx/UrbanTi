import { drizzle } from 'drizzle-orm/node-postgres';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import type { NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { postgresSchema } from './schema/postgres';

export type PostgresDatabase = ReturnType<typeof createPostgresClient>;
export type PostgresExecutor = PgDatabase<NodePgQueryResultHKT, typeof postgresSchema>;

export function createPostgresClient(pool: Pool) {
  return drizzle(pool, { schema: postgresSchema });
}
