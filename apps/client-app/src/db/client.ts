import { drizzle } from 'drizzle-orm/sqlite-proxy';
import type { SqliteExecutor } from './executor';
import { sqliteSchema } from './schema/sqlite';

/**
 * Single Drizzle ORM query builder over any SQLite executor. Drizzle emits
 * parameterized SQL; the executor only transports SQL + bound params, so no
 * untrusted value is ever concatenated into a query string.
 */
export function createDrizzleClient(executor: SqliteExecutor) {
  return drizzle(
    async (sql, params, method) => {
      if (method === 'run') {
        await executor.run(sql, params);
        return { rows: [] };
      }
      if (method === 'get') {
        const row = await executor.get(sql, params);
        return { rows: row ?? [] };
      }
      const rows = await executor.all(sql, params);
      return { rows };
    },
    { schema: sqliteSchema },
  );
}

export type AppDatabase = ReturnType<typeof createDrizzleClient>;
