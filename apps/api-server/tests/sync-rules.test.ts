import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const rulesPath = fileURLToPath(new URL('../../../powersync/sync-rules.yaml', import.meta.url));

interface StreamConfig {
  auto_subscribe?: boolean;
  priority?: number;
  query?: string;
  queries?: string[];
  with?: Record<string, string>;
}

interface ServiceConfig {
  config?: { edition?: number };
  streams?: Record<string, StreamConfig>;
}

function loadRules(): ServiceConfig {
  return parse(readFileSync(rulesPath, 'utf8')) as ServiceConfig;
}

function allQueries(stream: StreamConfig): string[] {
  return [stream.query, ...(stream.queries ?? [])].filter((value): value is string => typeof value === 'string');
}

describe('PowerSync sync-rules.yaml (edition 3)', () => {
  const rules = loadRules();
  const streams = Object.entries(rules.streams ?? {});
  const queries = streams.flatMap(([, stream]) => allQueries(stream));

  it('uses the current edition 3 Sync Streams configuration', () => {
    expect(rules.config?.edition).toBe(3);
    expect(streams.length).toBeGreaterThanOrEqual(3);
  });

  it('auto-subscribes every stream so terminals work offline after first sync', () => {
    for (const [name, stream] of streams) {
      expect(stream.auto_subscribe, `stream ${name} must auto_subscribe`).toBe(true);
    }
  });

  it('filters every query exclusively by the signed tenant_id auth parameter', () => {
    for (const query of queries) {
      expect(query).toContain("auth.parameter('tenant_id')");
      expect(query).not.toMatch(/subscription\.parameter/);
      expect(query).not.toMatch(/connection\.parameter/);
    }
    const tenantQuery = allQueries(rules.streams?.tenant_profile ?? {}).join('\n');
    expect(tenantQuery).toMatch(/FROM tenants\s+WHERE id = auth\.parameter\('tenant_id'\)/);
  });

  it('covers every tenant-scoped table and intentionally excludes local-only counters and ephemeral seat_locks', () => {
    const tables = new Set<string>();
    for (const query of queries) {
      for (const match of query.matchAll(/FROM\s+([a-z_]+)/g)) {
        if (match[1]) tables.add(match[1]);
      }
    }
    expect([...tables].sort()).toEqual([
      'audit_logs',
      'branches',
      'cash_shifts',
      'drivers',
      'route_fares',
      'route_stops',
      'routes',
      'tenants',
      'tickets',
      'trip_liquidations',
      'trips',
      'users',
      'vehicles',
    ]);
    for (const query of queries) {
      expect(query).not.toMatch(/FROM\s+counters\b/);
      expect(query).not.toMatch(/FROM\s+seat_locks\b/);
      expect(query).not.toMatch(/FROM\s+refresh_tokens\b/);
    }
  });

  it('references only tables that have an id primary key or tenant scoping as documented', () => {
    // Every synced table has a text `id` primary key in the Drizzle schema,
    // which PowerSync requires; `counters` (composite PK) is local-only.
    const expectedIdTables = new Set([
      'tenants',
      'branches',
      'users',
      'routes',
      'route_stops',
      'route_fares',
      'vehicles',
      'drivers',
      'trips',
      'cash_shifts',
      'tickets',
      'trip_liquidations',
      'audit_logs',
    ]);
    const fromTables = queries.flatMap((query) =>
      [...query.matchAll(/FROM\s+([a-z_]+)/g)].map((match) => match[1]).filter(Boolean),
    );
    for (const table of fromTables) {
      expect(expectedIdTables.has(table as string), `unexpected synced table ${table}`).toBe(true);
    }
  });
});
