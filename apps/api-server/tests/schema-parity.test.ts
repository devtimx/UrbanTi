import { getTableConfig as getPgTableConfig } from 'drizzle-orm/pg-core';
import { getTableConfig as getSqliteTableConfig } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { sqliteSchema } from '../../client-app/src/db/schema/sqlite';
import { postgresSchema } from '../src/db/schema/postgres';

function summarize(config: {
  name: string;
  columns: readonly { name: string; notNull: boolean; hasDefault: boolean }[];
  indexes: readonly { config: { name?: string; unique: boolean; columns: readonly unknown[] } }[];
  foreignKeys: readonly unknown[];
}) {
  return {
    name: config.name,
    columns: config.columns.map((column) => ({
      name: column.name,
      notNull: column.notNull,
      hasDefault: column.hasDefault,
    })),
    indexes: config.indexes
      .map((index) => ({
        name: index.config.name ?? '',
        unique: index.config.unique,
        columns: index.config.columns
          .map((column) => (column && typeof column === 'object' && 'name' in column ? String(column.name) : ''))
          .sort(),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    foreignKeys: config.foreignKeys.length,
  };
}

describe('SQLite <-> PostgreSQL schema parity', () => {
  it('defines the same tables in both dialects', () => {
    expect(Object.keys(postgresSchema).sort()).toEqual(Object.keys(sqliteSchema).sort());
  });

  it('keeps table names, columns, nullability, defaults, indexes and FKs aligned', () => {
    for (const key of Object.keys(sqliteSchema) as (keyof typeof sqliteSchema)[]) {
      const sqliteConfig = getSqliteTableConfig(sqliteSchema[key]);
      const postgresConfig = getPgTableConfig(postgresSchema[key]);
      expect(summarize(postgresConfig), `schema mismatch for table "${key}"`).toEqual(
        summarize(sqliteConfig),
      );
    }
  });

  it('uses integer centavos for every monetary column in PostgreSQL', () => {
    const moneyColumns = Object.values(postgresSchema).flatMap((table) => {
      const config = getPgTableConfig(table);
      return config.columns
        .filter((column) => column.name.endsWith('_cents'))
        .map((column) => ({
          table: config.name,
          column: column.name,
          sqlType: column.getSQLType(),
        }));
    });
    expect(moneyColumns.length).toBeGreaterThan(0);
    for (const entry of moneyColumns) {
      expect(entry.sqlType, `${entry.table}.${entry.column}`).toBe('integer');
    }
  });
});
