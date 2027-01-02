import type { Database } from 'sql.js';
import { hasSqliteHeader } from '@/db/executor';
import { loadSqlJs } from '@/db/drivers/sqljs';
import { sqliteMigrations } from '@/db/migrations';
import { BackupError } from './backup-format';

const REQUIRED_TABLES = [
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

export interface ValidateBackupDatabaseInput {
  databaseBytes: Uint8Array;
  expectedTenantId: string;
  metadataMigrationIds: readonly string[];
  /** Known migration ids in application order; defaults to the local migration list. */
  knownMigrationIds?: readonly string[];
}

export interface BackupDatabaseValidation {
  tenantId: string;
  appliedMigrationIds: string[];
}

function readRows(db: Database, sql: string): unknown[][] {
  const results = db.exec(sql);
  const first = results[0];
  if (!first) return [];
  return first.values as unknown[][];
}

/**
 * Validates a backup database before it is allowed to replace the live
 * terminal database: SQLite header, PRAGMA integrity_check, foreign keys,
 * required core tables, schema migration compatibility and tenant ownership.
 */
export async function validateBackupDatabase(
  input: ValidateBackupDatabaseInput,
): Promise<BackupDatabaseValidation> {
  if (!hasSqliteHeader(input.databaseBytes)) {
    throw new BackupError('INVALID_ARCHIVE', 'El contenido del respaldo no es una base SQLite válida.');
  }

  const knownOrder = input.knownMigrationIds ?? sqliteMigrations.map((migration) => migration.id);
  const SQL = await loadSqlJs();
  let db: Database | null = null;
  try {
    db = new SQL.Database(input.databaseBytes);
    db.exec('PRAGMA foreign_keys = ON;');

    const integrityRows = readRows(db, 'PRAGMA integrity_check');
    const integrityOk =
      integrityRows.length === 1 && integrityRows[0]?.length === 1 && integrityRows[0]?.[0] === 'ok';
    if (!integrityOk) {
      throw new BackupError(
        'INTEGRITY_CHECK_FAILED',
        'El respaldo no pasó la verificación de integridad de SQLite (PRAGMA integrity_check).',
      );
    }

    const foreignKeyRows = readRows(db, 'PRAGMA foreign_key_check');
    if (foreignKeyRows.length > 0) {
      throw new BackupError(
        'INTEGRITY_CHECK_FAILED',
        'El respaldo contiene referencias de integridad inválidas entre tablas.',
      );
    }

    const tableRows = readRows(db, "SELECT name FROM sqlite_master WHERE type = 'table'");
    const tableSet = new Set(tableRows.map((row) => String(row[0] ?? '')));
    for (const table of REQUIRED_TABLES) {
      if (!tableSet.has(table)) {
        throw new BackupError(
          'SCHEMA_INCOMPATIBLE',
          'El respaldo pertenece a una versión de esquema incompatible con esta terminal.',
        );
      }
    }
    if (!tableSet.has('_urbanti_migrations')) {
      throw new BackupError(
        'SCHEMA_INCOMPATIBLE',
        'El respaldo no contiene el historial de migraciones de UrbanTi.',
      );
    }

    const migrationRows = readRows(db, 'SELECT id FROM "_urbanti_migrations"');
    const appliedSet = new Set(migrationRows.map((row) => String(row[0] ?? '')));
    const orderedApplied = knownOrder.filter((id) => appliedSet.has(id));
    if (appliedSet.size !== orderedApplied.length || orderedApplied.length === 0) {
      throw new BackupError(
        'SCHEMA_INCOMPATIBLE',
        'El respaldo contiene migraciones desconocidas o incompletas para esta versión de UrbanTi.',
      );
    }
    const isPrefix = orderedApplied.every((id, index) => id === knownOrder[index]);
    if (!isPrefix) {
      throw new BackupError(
        'SCHEMA_INCOMPATIBLE',
        'El respaldo no corresponde a una versión anterior compatible de UrbanTi.',
      );
    }
    if (
      input.metadataMigrationIds.length !== orderedApplied.length ||
      input.metadataMigrationIds.some((id, index) => id !== orderedApplied[index])
    ) {
      throw new BackupError(
        'INVALID_ARCHIVE',
        'Las migraciones declaradas en los metadatos no coinciden con la base del respaldo.',
      );
    }

    const tenantRows = readRows(db, 'SELECT id FROM tenants ORDER BY id');
    const tenantIds = [...new Set(tenantRows.map((row) => String(row[0] ?? '')))];
    if (tenantIds.length !== 1 || tenantIds[0] !== input.expectedTenantId) {
      throw new BackupError(
        'TENANT_MISMATCH',
        'El respaldo pertenece a otra empresa y no puede restaurarse en esta terminal.',
      );
    }

    return { tenantId: tenantIds[0]!, appliedMigrationIds: orderedApplied };
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError(
      'INTEGRITY_CHECK_FAILED',
      'No se pudo validar la integridad del respaldo; el archivo puede estar dañado.',
    );
  } finally {
    try {
      db?.close();
    } catch {
      // Closing a failed validation handle must not hide the validation error.
    }
  }
}
