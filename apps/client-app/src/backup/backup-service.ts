import {
  AuthenticateWithPinUseCase,
  type Clock,
  type IdGenerator,
  type PinHasher,
  type UnitOfWork,
} from '@urbanti/shared-domain';
import type { SqliteExecutor } from '@/db/executor';
import { runSqliteMigrations, sqliteMigrations } from '@/db/migrations';
import {
  BACKUP_SCHEMA_VERSION,
  BackupError,
  encodeBackupArchive,
  parseBackupArchive,
  suggestedBackupFileName,
  type BackupMetadata,
  type BackupSource,
} from './backup-format';
import {
  pruneRestorePoints,
  resolveRestorePointStore,
  type RestorePointEntry,
  type RestorePointStore,
} from './restore-point-store';
import { validateBackupDatabase } from './sqlite-validator';

export interface BackupServiceDeps {
  executor: SqliteExecutor;
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  pinHasher: PinHasher;
  tenantId: string;
  terminalId: string;
  restorePointStore?: RestorePointStore | null;
  onDatabaseReplaced?: () => Promise<void> | void;
}

export interface CreateBackupOptions {
  source?: BackupSource;
  actorUserId?: string | null;
  /** Optional passphrase; encrypts the SQLite payload with AES-256-GCM (PBKDF2-SHA256). */
  passphrase?: string | null;
}

export interface CreatedBackup {
  archive: Uint8Array;
  metadata: BackupMetadata;
  fileName: string;
}

export interface RestoreBackupInput {
  archiveBytes: Uint8Array;
  ownerUserId: string;
  ownerPin: string;
  fileName?: string | null;
  terminalId?: string;
  /** Passphrase required only when the archive is encrypted. */
  passphrase?: string | null;
}

export interface RestoreBackupResult {
  metadata: BackupMetadata;
  restorePointId: string;
  appliedMigrationIds: string[];
}

export type RestorePointSummary = Omit<RestorePointEntry, 'archive'>;

/**
 * Local backup & restore service. Backups are produced hot via
 * `VACUUM INTO`/driver snapshot, wrapped with metadata + SHA-256, and restored
 * only after integrity/schema/tenant validation and an OWNER PIN re-auth,
 * saving a PRE_RESTORE point first so an operator can roll back.
 */
export class BackupService {
  private readonly executor: SqliteExecutor;
  private readonly uow: UnitOfWork;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly pinHasher: PinHasher;
  private readonly tenantId: string;
  private readonly terminalId: string;
  private readonly restorePointStore: RestorePointStore;
  private readonly onDatabaseReplaced?: () => Promise<void> | void;

  constructor(deps: BackupServiceDeps) {
    this.executor = deps.executor;
    this.uow = deps.uow;
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.pinHasher = deps.pinHasher;
    this.tenantId = deps.tenantId;
    this.terminalId = deps.terminalId;
    this.restorePointStore = resolveRestorePointStore(deps.restorePointStore);
    this.onDatabaseReplaced = deps.onDatabaseReplaced;
  }

  private async readAppliedMigrationIds(): Promise<string[]> {
    const rows = await this.executor.all('SELECT id FROM "_urbanti_migrations"');
    const applied = new Set(rows.map((row) => String(row[0] ?? '')));
    return sqliteMigrations.map((migration) => migration.id).filter((id) => applied.has(id));
  }

  async createBackup(options: CreateBackupOptions = {}): Promise<CreatedBackup> {
    const source = options.source ?? 'MANUAL';
    const context = await this.uow.read(async (repos) => {
      const tenant = await repos.tenants.findById(this.tenantId);
      if (!tenant) {
        throw new BackupError('TENANT_NOT_FOUND', 'No se encontró la empresa configurada en esta terminal.');
      }
      const exactBranch = await repos.branches.findByCode(this.tenantId, this.terminalId);
      let branch = exactBranch;
      let branchResolution: 'TERMINAL' | 'MAIN_HUB_FALLBACK' | 'UNASSIGNED' = exactBranch ? 'TERMINAL' : 'UNASSIGNED';
      if (!exactBranch) {
        // Legacy/default terminals such as `CAJA-01` do not match a branch code;
        // attribute the backup to the active main hub so the file is not orphaned.
        const branches = await repos.branches.listByTenant(this.tenantId);
        const mainHub = branches.find((item) => item.isMainHub && item.isActive) ?? branches.find((item) => item.isMainHub);
        if (mainHub) {
          branch = mainHub;
          branchResolution = 'MAIN_HUB_FALLBACK';
        }
      }
      return { tenant, exactBranch, branch, branchResolution };
    });

    const migrationIds = await this.readAppliedMigrationIds();
    if (migrationIds.length === 0) {
      throw new BackupError(
        'SCHEMA_INCOMPATIBLE',
        'La base local no tiene migraciones aplicadas; no se puede generar un respaldo.',
      );
    }
    const databaseBytes = await this.executor.exportDatabase();
    const createdAt = this.clock.now().toISOString();
    const { archive, metadata } = await encodeBackupArchive(
      {
        metadata: {
          tenantId: this.tenantId,
          branchId: context.branch?.id ?? null,
          branchCode: context.branch?.code ?? null,
          branchName: context.branch?.name ?? null,
          branchResolution: context.branchResolution,
          terminalId: this.terminalId,
          createdAt,
          source,
          migrationIds,
          schemaVersion: BACKUP_SCHEMA_VERSION,
        },
        databaseBytes,
      },
      { passphrase: options.passphrase },
    );
    // Legacy terminals keep their terminal label in the portable file name even
    // when metadata is attributed to the main hub fallback.
    const fileName = suggestedBackupFileName({
      branchCode: context.exactBranch?.code ?? null,
      branchName: context.exactBranch?.name ?? null,
      terminalId: metadata.terminalId,
      createdAt: metadata.createdAt,
      source: metadata.source,
    });
    return { archive, metadata, fileName };
  }

  async restoreBackup(input: RestoreBackupInput): Promise<RestoreBackupResult> {
    const { metadata, databaseBytes } = await parseBackupArchive(input.archiveBytes, {
      passphrase: input.passphrase,
    });

    if (metadata.tenantId !== this.tenantId) {
      throw new BackupError(
        'TENANT_MISMATCH',
        'El respaldo pertenece a otra empresa y no puede restaurarse en esta terminal.',
      );
    }

    const validation = await validateBackupDatabase({
      databaseBytes,
      expectedTenantId: this.tenantId,
      metadataMigrationIds: metadata.migrationIds,
    });

    const authenticate = new AuthenticateWithPinUseCase({
      uow: this.uow,
      clock: this.clock,
      ids: this.ids,
      pinHasher: this.pinHasher,
      config: { allowedRoles: ['OWNER'] },
    });
    await authenticate.execute({
      tenantId: this.tenantId,
      userId: input.ownerUserId,
      pin: input.ownerPin,
      terminalId: input.terminalId ?? this.terminalId,
    });

    let previousBackup: CreatedBackup;
    try {
      previousBackup = await this.createBackup({ source: 'PRE_RESTORE' });
    } catch (error) {
      if (error instanceof BackupError) throw error;
      throw new BackupError(
        'RESTORE_POINT_FAILED',
        'No se pudo generar el punto de restauración previo; la base local no fue modificada.',
      );
    }
    const restorePoint: RestorePointEntry = {
      id: this.ids.next(),
      tenantId: this.tenantId,
      fileName: previousBackup.fileName,
      createdAt: previousBackup.metadata.createdAt,
      source: 'PRE_RESTORE',
      metadata: previousBackup.metadata,
      archive: previousBackup.archive,
    };
    try {
      await this.restorePointStore.put(restorePoint);
    } catch {
      throw new BackupError(
        'RESTORE_POINT_FAILED',
        'No se pudo guardar el punto de restauración previo; la base local no fue modificada.',
      );
    }
    try {
      // Retention is hygiene after a successful restore point save; never fail the restore here.
      await pruneRestorePoints(this.restorePointStore, this.tenantId);
    } catch {
      // Keep the newly saved restore point even if pruning older points fails.
    }

    try {
      await this.executor.replaceDatabase(databaseBytes);
    } catch {
      throw new BackupError('RESTORE_FAILED', 'No se pudo reemplazar la base local con el respaldo validado.');
    }

    try {
      await runSqliteMigrations(this.executor);
    } catch {
      // Roll back to the pre-restore point if upgrading the restored schema fails.
      try {
        // PRE_RESTORE backups are always created unencrypted for internal rollback.
        const previousParsed = await parseBackupArchive(previousBackup.archive);
        await this.executor.replaceDatabase(previousParsed.databaseBytes);
        await runSqliteMigrations(this.executor);
      } catch {
        // Best-effort rollback; the original failure below is what matters.
      }
      throw new BackupError(
        'MIGRATION_FAILED',
        'No se pudieron aplicar las migraciones al respaldo; se intentó conservar la base anterior.',
      );
    }

    const appliedMigrationIds = await this.readAppliedMigrationIds();
    const nowIso = this.clock.now().toISOString();
    await this.uow.transaction(async (repos) => {
      await repos.auditLogs.append({
        id: this.ids.next(),
        tenantId: this.tenantId,
        actorUserId: input.ownerUserId,
        action: 'backup.restored',
        entityType: 'backup',
        entityId: metadata.databaseSha256,
        metadataJson: JSON.stringify({
          restorePointId: restorePoint.id,
          source: metadata.source,
          fileName: input.fileName ?? null,
          schemaVersion: metadata.schemaVersion,
          databaseSha256: metadata.databaseSha256,
          appliedMigrationIds,
          terminalId: input.terminalId ?? this.terminalId,
          restoredAt: nowIso,
        }),
        createdAt: nowIso,
      });
    });

    if (this.onDatabaseReplaced) {
      try {
        await this.onDatabaseReplaced();
      } catch {
        // Sync state reset is advisory; the restored database is already active.
      }
    }

    return {
      metadata,
      restorePointId: restorePoint.id,
      appliedMigrationIds: appliedMigrationIds.length > 0 ? appliedMigrationIds : validation.appliedMigrationIds,
    };
  }

  async listRestorePoints(): Promise<RestorePointSummary[]> {
    const entries = await this.restorePointStore.list(this.tenantId);
    return entries.map(({ archive: _archive, ...summary }) => summary);
  }
}
