import { pathToFileURL } from 'node:url';
import { Pool, type PoolClient } from 'pg';

/** Tables replicated by PowerSync (must match `powersync/sync-rules.yaml`). */
export const POWERSYNC_TABLES = [
  'tenants',
  'branches',
  'users',
  'routes',
  'route_stops',
  'route_fares',
  'vehicles',
  'drivers',
  'trips',
  'tickets',
  'cash_shifts',
  'trip_liquidations',
  'audit_logs',
] as const;

export const POWERSYNC_PUBLICATION = 'powersync';
export const POWERSYNC_ROLE = 'powersync_role';

export interface ReplicationSetupResult {
  roleCreated: boolean;
  publicationCreated: boolean;
  tables: readonly string[];
}

interface Queryable {
  query(text: string, params?: readonly unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>;
}

/**
 * Runs a server-formatted DDL statement (`format('%I', ...)` / `%L`) so role
 * and publication identifiers never rely on client-side string concatenation.
 */
async function executeFormatted(
  client: Queryable,
  template: string,
  params: readonly unknown[],
): Promise<string> {
  const formatted = await client.query(
    // `format` accepts variadic "any" arguments, so every placeholder must be
    // cast to text explicitly or PostgreSQL cannot infer the parameter types.
    `SELECT format($1::text, ${params.map((_, index) => `$${index + 2}::text`).join(', ')}) AS statement`,
    [template, ...params],
  );
  const statement = String(formatted.rows[0]?.statement ?? '');
  await client.query(statement);
  return statement;
}

/**
 * Prepares PostgreSQL for PowerSync logical replication:
 * - verifies `wal_level=logical` (a restart-required server setting);
 * - creates/updates the `powersync_role` login replication role with the
 *   provided password (never stored or logged);
 * - grants SELECT on the replicated tables;
 * - creates the `powersync` publication over the 13 synced tables.
 *
 * The function is idempotent and safe to run on every API container startup.
 */
export async function ensurePowerSyncReplication(
  client: Queryable,
  options: { replicationPassword: string; roleName?: string; publicationName?: string },
): Promise<ReplicationSetupResult> {
  const roleName = options.roleName ?? POWERSYNC_ROLE;
  const publicationName = options.publicationName ?? POWERSYNC_PUBLICATION;
  const password = options.replicationPassword;
  if (!password || password.length < 16) {
    throw new Error('La contraseña de replicación de PowerSync debe tener al menos 16 caracteres');
  }

  const walLevel = await client.query('SHOW wal_level');
  if (walLevel.rows[0]?.wal_level !== 'logical') {
    throw new Error(
      'PostgreSQL requiere wal_level=logical para replicación lógica (agregar -c wal_level=logical y reiniciar)',
    );
  }

  const roleExists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleName]);
  let roleCreated = false;
  if (roleExists.rows.length === 0) {
    await executeFormatted(
      client,
      'CREATE ROLE %I WITH LOGIN REPLICATION PASSWORD %L',
      [roleName, password],
    );
    roleCreated = true;
  } else {
    await executeFormatted(
      client,
      'ALTER ROLE %I WITH LOGIN REPLICATION PASSWORD %L',
      [roleName, password],
    );
  }

  for (const table of POWERSYNC_TABLES) {
    await executeFormatted(client, 'GRANT SELECT ON TABLE public.%I TO %I', [table, roleName]);
  }

  const publicationExists = await client.query('SELECT 1 FROM pg_publication WHERE pubname = $1', [
    publicationName,
  ]);
  let publicationCreated = false;
  if (publicationExists.rows.length === 0) {
    const columns = POWERSYNC_TABLES.map(() => '%I').join(', ');
    await executeFormatted(
      client,
      `CREATE PUBLICATION %I FOR TABLE ${columns}`,
      [publicationName, ...POWERSYNC_TABLES],
    );
    publicationCreated = true;
  } else {
    const existing = await client.query(
      `SELECT schemaname, tablename FROM pg_publication_tables WHERE pubname = $1`,
      [publicationName],
    );
    const published = new Set(existing.rows.map((row) => String(row.tablename)));
    for (const table of POWERSYNC_TABLES) {
      if (!published.has(table)) {
        await executeFormatted(client, `ALTER PUBLICATION %I ADD TABLE public.%I`, [
          publicationName,
          table,
        ]);
      }
    }
  }

  return { roleCreated, publicationCreated, tables: POWERSYNC_TABLES };
}

export async function setupReplicationOnPool(pool: Pool, replicationPassword: string): Promise<ReplicationSetupResult> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await ensurePowerSyncReplication(
      {
        query: (text, params) => client.query(text, params as unknown[] | undefined),
      },
      { replicationPassword },
    );
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Original error is more actionable.
    }
    throw error;
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  const password = process.env.POWERSYNC_REPLICATION_PASSWORD;
  if (!connectionString) throw new Error('DATABASE_URL es obligatoria para configurar replicación');
  if (!password) {
    throw new Error('POWERSYNC_REPLICATION_PASSWORD es obligatoria para configurar replicación');
  }
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 10_000 });
  try {
    const result = await setupReplicationOnPool(pool, password);
    console.log(
      `[urbanti-api] replicación PowerSync lista (rol ${result.roleCreated ? 'creado' : 'actualizado'}, publicación ${result.publicationCreated ? 'creada' : 'actualizada'}, ${result.tables.length} tablas)`,
    );
  } finally {
    await pool.end();
  }
}

const entryPath = process.argv[1];
const invokedDirectly = entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href;
if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(
      '[urbanti-api] no se pudo configurar la replicación lógica',
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  });
}
