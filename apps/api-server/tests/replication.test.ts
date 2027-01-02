import { describe, expect, it } from 'vitest';
import {
  ensurePowerSyncReplication,
  POWERSYNC_PUBLICATION,
  POWERSYNC_ROLE,
  POWERSYNC_TABLES,
} from '../src/db/replication';

interface FakeQueryResult {
  rows: Array<Record<string, unknown>>;
  rowCount: number | null;
}

interface FakeReplicationOptions {
  walLevel?: string;
  roleExists?: boolean;
  publicationExists?: boolean;
  publishedTables?: readonly string[];
}

/** Minimal emulation of PostgreSQL `format('%I', ...)` / `format('%L', ...)`. */
function pgFormat(template: string, params: readonly unknown[]): string {
  let index = 0;
  return template.replace(/%([IL])/g, (_match, spec: string) => {
    const value = params[index];
    index += 1;
    if (spec === 'I') {
      return `"${String(value).replace(/"/g, '""')}"`;
    }
    return `'${String(value).replace(/'/g, "''")}'`;
  });
}

/**
 * Fake PostgreSQL client that reproduces the real server behavior we hit in
 * E2E: `format($1::text, $2, ...)` fails when a variadic parameter is not
 * explicitly cast to text (`could not determine data type of parameter $2`).
 */
class FakeReplicationClient {
  readonly formattedSql: string[] = [];
  readonly statements: string[] = [];

  constructor(private readonly options: FakeReplicationOptions = {}) {}

  async query(text: string, params: readonly unknown[] = []): Promise<FakeQueryResult> {
    if (text === 'SHOW wal_level') {
      return { rows: [{ wal_level: this.options.walLevel ?? 'logical' }], rowCount: 1 };
    }

    if (text.startsWith('SELECT format(')) {
      const expectedPlaceholders = params
        .slice(1)
        .map((_, index) => `$${index + 2}::text`)
        .join(', ');
      const expectedSql = `SELECT format($1::text, ${expectedPlaceholders}) AS statement`;
      if (params.length > 1 && text !== expectedSql) {
        throw new Error('could not determine data type of parameter $2');
      }
      this.formattedSql.push(text);
      const statement = pgFormat(String(params[0]), params.slice(1));
      return { rows: [{ statement }], rowCount: 1 };
    }

    if (text === 'SELECT 1 FROM pg_roles WHERE rolname = $1') {
      const rows = this.options.roleExists ? [{ exists: 1 }] : [];
      return { rows, rowCount: rows.length };
    }

    if (text === 'SELECT 1 FROM pg_publication WHERE pubname = $1') {
      const rows = this.options.publicationExists ? [{ exists: 1 }] : [];
      return { rows, rowCount: rows.length };
    }

    if (text.startsWith('SELECT schemaname, tablename FROM pg_publication_tables')) {
      const rows = (this.options.publishedTables ?? []).map((tablename) => ({
        schemaname: 'public',
        tablename,
      }));
      return { rows, rowCount: rows.length };
    }

    this.statements.push(text);
    return { rows: [], rowCount: null };
  }
}

const PASSWORD = 'super-secret-replication-password';

describe('ensurePowerSyncReplication', () => {
  it('creates role, grants and publication over the 13 synced tables', async () => {
    const client = new FakeReplicationClient();

    const result = await ensurePowerSyncReplication(client, { replicationPassword: PASSWORD });

    expect(result).toEqual({
      roleCreated: true,
      publicationCreated: true,
      tables: POWERSYNC_TABLES,
    });
    expect(result.tables).toHaveLength(13);
    expect(client.statements).toContain(
      `CREATE ROLE "powersync_role" WITH LOGIN REPLICATION PASSWORD '${PASSWORD}'`,
    );
    expect(client.statements).toContain(
      `CREATE PUBLICATION "powersync" FOR TABLE ${POWERSYNC_TABLES.map((table) => `"${table}"`).join(', ')}`,
    );
    const grants = client.statements.filter((statement) => statement.startsWith('GRANT SELECT'));
    expect(grants).toHaveLength(13);
    for (const table of POWERSYNC_TABLES) {
      expect(grants).toContain(`GRANT SELECT ON TABLE public."${table}" TO "powersync_role"`);
    }
  });

  it('binds all format() parameters as text instead of concatenating identifiers', async () => {
    const client = new FakeReplicationClient();

    await ensurePowerSyncReplication(client, { replicationPassword: PASSWORD });

    expect(client.formattedSql.length).toBeGreaterThan(0);
    for (const sql of client.formattedSql) {
      expect(sql).toMatch(/^SELECT format\(\$1::text(?:, \$\d+::text)+\) AS statement$/);
      const placeholders = [...sql.matchAll(/\$(\d+)::text/g)].map((match) => Number(match[1]));
      expect(placeholders).toEqual(placeholders.map((_, index) => index + 1));
      expect(sql).not.toContain('powersync_role');
      expect(sql).not.toContain(PASSWORD);
    }
  });

  it('is idempotent when the role and publication already cover every table', async () => {
    const client = new FakeReplicationClient({
      roleExists: true,
      publicationExists: true,
      publishedTables: POWERSYNC_TABLES,
    });

    const result = await ensurePowerSyncReplication(client, { replicationPassword: PASSWORD });

    expect(result.roleCreated).toBe(false);
    expect(result.publicationCreated).toBe(false);
    expect(client.statements.some((statement) => statement.startsWith('CREATE ROLE'))).toBe(false);
    expect(client.statements.some((statement) => statement.startsWith('CREATE PUBLICATION'))).toBe(false);
    expect(client.statements.some((statement) => statement.startsWith('ALTER PUBLICATION'))).toBe(false);
    expect(
      client.statements.some((statement) =>
        statement.startsWith(`ALTER ROLE "powersync_role" WITH LOGIN REPLICATION PASSWORD`),
      ),
    ).toBe(true);
  });

  it('adds only the tables missing from an existing publication', async () => {
    const existingTables = POWERSYNC_TABLES.filter((table) => table !== 'branches' && table !== 'tickets');
    const client = new FakeReplicationClient({
      roleExists: true,
      publicationExists: true,
      publishedTables: existingTables,
    });

    const result = await ensurePowerSyncReplication(client, { replicationPassword: PASSWORD });

    expect(result.publicationCreated).toBe(false);
    const alters = client.statements.filter((statement) => statement.startsWith('ALTER PUBLICATION'));
    expect(alters).toEqual([
      'ALTER PUBLICATION "powersync" ADD TABLE public."branches"',
      'ALTER PUBLICATION "powersync" ADD TABLE public."tickets"',
    ]);
  });

  it('quotes untrusted role identifiers instead of interpolating them into SQL', async () => {
    const client = new FakeReplicationClient();
    const maliciousRole = 'bad"role; DROP TABLE tickets; --';

    await ensurePowerSyncReplication(client, {
      replicationPassword: PASSWORD,
      roleName: maliciousRole,
    });

    const createRole = client.statements.find((statement) => statement.startsWith('CREATE ROLE'));
    expect(createRole).toBe(
      `CREATE ROLE "bad""role; DROP TABLE tickets; --" WITH LOGIN REPLICATION PASSWORD '${PASSWORD}'`,
    );
    expect(
      client.statements.filter((statement) => statement.startsWith('GRANT SELECT')).every((statement) =>
        statement.endsWith('TO "bad""role; DROP TABLE tickets; --"'),
      ),
    ).toBe(true);
  });

  it('rejects servers where wal_level is not logical', async () => {
    const client = new FakeReplicationClient({ walLevel: 'replica' });

    await expect(
      ensurePowerSyncReplication(client, { replicationPassword: PASSWORD }),
    ).rejects.toThrow(/wal_level=logical/);
    expect(client.statements).toHaveLength(0);
  });

  it('rejects weak replication passwords before touching the server', async () => {
    const client = new FakeReplicationClient();

    await expect(
      ensurePowerSyncReplication(client, { replicationPassword: 'short' }),
    ).rejects.toThrow(/al menos 16 caracteres/);
    expect(client.statements).toHaveLength(0);
    expect(client.formattedSql).toHaveLength(0);
  });

  it('uses the default PowerSync role and publication names', async () => {
    expect(POWERSYNC_ROLE).toBe('powersync_role');
    expect(POWERSYNC_PUBLICATION).toBe('powersync');
  });
});
