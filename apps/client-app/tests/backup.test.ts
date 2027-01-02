import { describe, expect, it } from 'vitest';
import { loadSqlJs } from '@/db/drivers/sqljs';
import {
  SEED_BRANCH_IDS,
  SEED_DISPATCHER_ID,
  SEED_DEMO_PINS,
  SEED_OWNER_ID,
  SEED_STOP_IDS,
  SEED_TENANT_ID,
  SEED_TRIP_FIXED_TOMORROW_ID,
} from '@/db/seed';
import { runAutoBackupAfterShiftClose, describeBackupFailure } from '@/backup/auto-backup';
import {
  BACKUP_ENCRYPTED_MAGIC,
  BACKUP_ENCRYPTION_ITERATIONS,
  BACKUP_MAGIC,
  BACKUP_SCHEMA_VERSION,
  BackupError,
  encodeBackupArchive,
  isEncryptedBackupArchive,
  parseBackupArchive,
  suggestedBackupFileName,
  type BackupMetadata,
} from '@/backup/backup-format';
import type { BackupPlatform } from '@/backup/platform-backup';
import {
  MAX_RESTORE_POINTS_PER_TENANT,
  createMemoryRestorePointStore,
  pruneRestorePoints,
} from '@/backup/restore-point-store';
import { validateBackupDatabase } from '@/backup/sqlite-validator';
import { TEST_SELL_BASE, createTestApp, openDefaultShift } from './helpers';

const SQLITE_BYTES = new Uint8Array([
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00,
  0x10, 0x00, 0x01, 0x01, 0x00, 0x40, 0x20, 0x20, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x02,
]);

function sampleMetadata(): Omit<BackupMetadata, 'formatVersion' | 'databaseBytes' | 'databaseSha256'> {
  return {
    tenantId: SEED_TENANT_ID,
    branchId: SEED_BRANCH_IDS.s0,
    branchCode: 'SUC-01',
    branchName: 'Terminal Matriz Morelia',
    terminalId: 'SUC-01',
    createdAt: '2030-01-15T10:00:00.000Z',
    source: 'MANUAL',
    migrationIds: ['0000_sturdy_bloodscream'],
    schemaVersion: BACKUP_SCHEMA_VERSION,
  };
}

async function modifyDatabase(bytes: Uint8Array, sql: string): Promise<Uint8Array> {
  const SQL = await loadSqlJs();
  const db = new SQL.Database(bytes);
  try {
    db.exec(sql);
    return db.export();
  } finally {
    db.close();
  }
}

async function issueTicket(app: Awaited<ReturnType<typeof createTestApp>>, terminalId: string, seatNumber: number) {
  return app.sellTicket.execute({
    ...TEST_SELL_BASE,
    terminalId,
    tripId: SEED_TRIP_FIXED_TOMORROW_ID,
    seatNumbers: [seatNumber],
    originStopId: SEED_STOP_IDS.s0,
    destinationStopId: SEED_STOP_IDS.s3,
    passengerType: 'ADULT',
    cashReceivedCents: 6000,
    idempotencyKey: app.newKey(),
  });
}

function savingPlatform() {
  let saved: { fileName: string; archive: Uint8Array; location: string | null } | null = null;
  const platform: BackupPlatform = {
    async saveArchive({ fileName, archive }) {
      saved = { fileName, archive, location: `/media/usb/${fileName}` };
      return { saved: true, fileName, location: saved.location };
    },
    async openArchive() {
      return null;
    },
  };
  return { platform, getSaved: () => saved };
}

describe('Backup archive format (.urbanti-backup)', () => {
  it('round-trips metadata + SQLite bytes with SHA-256 and rejects tampering or truncation', async () => {
    const { archive, metadata } = await encodeBackupArchive({
      metadata: sampleMetadata(),
      databaseBytes: SQLITE_BYTES,
    });
    expect(metadata).toMatchObject({
      formatVersion: 1,
      databaseBytes: SQLITE_BYTES.length,
      schemaVersion: '1.1.0',
    });
    expect(metadata.databaseSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(new TextDecoder().decode(archive.slice(0, BACKUP_MAGIC.length))).toBe(BACKUP_MAGIC);

    const parsed = await parseBackupArchive(archive);
    expect(parsed.metadata).toEqual(metadata);
    expect(parsed.databaseBytes).toEqual(SQLITE_BYTES);

    const tampered = archive.slice();
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
    await expect(parseBackupArchive(tampered)).rejects.toMatchObject({ code: 'INTEGRITY_CHECK_FAILED' });

    await expect(parseBackupArchive(archive.slice(0, archive.length - 1))).rejects.toMatchObject({
      code: 'INVALID_ARCHIVE',
    });
    const badMagic = archive.slice();
    badMagic[0] = 0x58;
    await expect(parseBackupArchive(badMagic)).rejects.toMatchObject({ code: 'INVALID_ARCHIVE' });
    await expect(parseBackupArchive(new Uint8Array(4))).rejects.toBeInstanceOf(BackupError);
  });

  it('optionally encrypts the SQLite payload with AES-256-GCM and rejects missing, weak or wrong passphrases', async () => {
    const passphrase = 'correct-horse-battery-staple';
    const { archive, metadata } = await encodeBackupArchive(
      { metadata: sampleMetadata(), databaseBytes: SQLITE_BYTES },
      { passphrase },
    );
    expect(metadata).toMatchObject({ formatVersion: 1, databaseBytes: SQLITE_BYTES.length });
    expect(isEncryptedBackupArchive(archive)).toBe(true);
    expect(new TextDecoder().decode(archive.slice(0, BACKUP_ENCRYPTED_MAGIC.length))).toBe(
      BACKUP_ENCRYPTED_MAGIC,
    );
    expect(archive.slice(archive.length - SQLITE_BYTES.length)).not.toEqual(SQLITE_BYTES);

    await expect(parseBackupArchive(archive)).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });
    await expect(parseBackupArchive(archive, { passphrase: '   ' })).rejects.toMatchObject({
      code: 'PASSPHRASE_REQUIRED',
    });
    await expect(parseBackupArchive(archive, { passphrase: 'wrong-passphrase' })).rejects.toMatchObject({
      code: 'INVALID_PASSPHRASE',
    });

    const parsed = await parseBackupArchive(archive, { passphrase });
    expect(parsed.metadata).toEqual(metadata);
    expect(parsed.databaseBytes).toEqual(SQLITE_BYTES);

    const tampered = archive.slice();
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
    await expect(parseBackupArchive(tampered, { passphrase })).rejects.toMatchObject({
      code: 'INVALID_PASSPHRASE',
    });

    // Tampering with the iteration count is rejected before deriving a key.
    const badHeader = archive.slice();
    const iterationsOffset = BACKUP_ENCRYPTED_MAGIC.length + 4 + new TextEncoder().encode(JSON.stringify(metadata)).length;
    badHeader.set([0, 0, 0, 1], iterationsOffset);
    await expect(parseBackupArchive(badHeader, { passphrase })).rejects.toMatchObject({
      code: 'INVALID_ARCHIVE',
    });

    await expect(
      encodeBackupArchive({ metadata: sampleMetadata(), databaseBytes: SQLITE_BYTES }, { passphrase: 'short' }),
    ).rejects.toMatchObject({ code: 'WEAK_PASSPHRASE' });
    expect(BACKUP_ENCRYPTION_ITERATIONS).toBeGreaterThanOrEqual(210_000);
  });

  it('prunes restore points beyond the per-tenant retention limit newest first', async () => {
    const store = createMemoryRestorePointStore();
    const baseMetadata = (createdAt: string): BackupMetadata => ({
      ...sampleMetadata(),
      createdAt,
      formatVersion: 1,
      databaseBytes: SQLITE_BYTES.length,
      databaseSha256: 'a'.repeat(64),
    });
    for (let index = 0; index < 7; index += 1) {
      const createdAt = `2030-01-0${index + 1}T10:00:00.000Z`;
      await store.put({
        id: `point-${index}`,
        tenantId: SEED_TENANT_ID,
        fileName: `pre-${index}.urbanti-backup`,
        createdAt,
        source: 'PRE_RESTORE',
        metadata: baseMetadata(createdAt),
        archive: SQLITE_BYTES,
      });
    }
    await store.put({
      id: 'other-tenant-point',
      tenantId: '01999999-0000-7000-8000-000000000999',
      fileName: 'other.urbanti-backup',
      createdAt: '2030-01-01T10:00:00.000Z',
      source: 'PRE_RESTORE',
      metadata: baseMetadata('2030-01-01T10:00:00.000Z'),
      archive: SQLITE_BYTES,
    });

    const removed = await pruneRestorePoints(store, SEED_TENANT_ID);
    expect(removed).toEqual(['point-1', 'point-0']);
    expect((await store.list(SEED_TENANT_ID)).map((entry) => entry.id)).toEqual([
      'point-6',
      'point-5',
      'point-4',
      'point-3',
      'point-2',
    ]);
    expect(await store.list(SEED_TENANT_ID)).toHaveLength(MAX_RESTORE_POINTS_PER_TENANT);
    expect(await store.get('other-tenant-point')).not.toBeNull();
  });

  it('builds sanitized portable file names per source', () => {
    expect(
      suggestedBackupFileName({
        branchCode: 'SUC-01',
        branchName: 'Terminal Matriz',
        terminalId: 'CAJA-01',
        createdAt: '2030-01-15T10:00:00.000Z',
        source: 'Z_CLOSE',
      }),
    ).toBe('urbanti-corte-z-suc-01-20300115-100000.urbanti-backup');
    expect(
      suggestedBackupFileName({
        branchCode: null,
        branchName: 'Sucursal Patzcuaro',
        terminalId: 'CAJA-01',
        createdAt: '2030-01-15T10:00:00.000Z',
        source: 'PRE_RESTORE',
      }),
    ).toBe('urbanti-pre-restauracion-sucursal-patzcuaro-20300115-100000.urbanti-backup');
  });
});

describe('BackupService (create, validate, restore with OWNER PIN)', () => {
  it('creates a hot backup and restores it only with an OWNER PIN after saving a PRE_RESTORE rollback point', async () => {
    const restoreStore = createMemoryRestorePointStore();
    const app = await createTestApp({ terminalId: 'SUC-01', restorePointStore: restoreStore });
    await app.openCashShift.execute({
      tenantId: SEED_TENANT_ID,
      terminalId: 'SUC-01',
      userId: SEED_DISPATCHER_ID,
      openingCashCents: 50_000,
    });
    const firstSale = await issueTicket(app, 'SUC-01', 1);
    const firstTicketId = firstSale.tickets[0]!.id;

    const created = await app.backup.createBackup({ source: 'MANUAL', actorUserId: SEED_DISPATCHER_ID });
    expect(created.metadata).toMatchObject({
      tenantId: SEED_TENANT_ID,
      branchId: SEED_BRANCH_IDS.s0,
      branchCode: 'SUC-01',
      branchName: 'Terminal Matriz Morelia',
      terminalId: 'SUC-01',
      source: 'MANUAL',
      formatVersion: 1,
      schemaVersion: '1.1.0',
    });
    expect(created.metadata.migrationIds).toEqual([
      '0000_sturdy_bloodscream',
      '0001_smiling_brother_voodoo',
      '0002_pretty_surge',
    ]);
    expect(created.fileName).toMatch(/^urbanti-backup-suc-01-\d{8}-\d{6}\.urbanti-backup$/);
    const parsed = await parseBackupArchive(created.archive);
    expect(parsed.metadata).toEqual(created.metadata);
    expect(parsed.databaseBytes.length).toBe(created.metadata.databaseBytes);

    // Diverge live data after the backup so restore has an observable effect.
    const secondSale = await issueTicket(app, 'SUC-01', 2);
    const beforeRestore = await app.uow.read((repos) =>
      repos.tickets.listByTrip(SEED_TENANT_ID, SEED_TRIP_FIXED_TOMORROW_ID),
    );
    expect(beforeRestore.map((ticket) => ticket.id)).toEqual(
      expect.arrayContaining([firstTicketId, secondSale.tickets[0]!.id]),
    );
    expect(beforeRestore).toHaveLength(2);

    // Non-OWNER and wrong PIN are rejected before any restore point or DB mutation.
    await expect(
      app.backup.restoreBackup({
        archiveBytes: created.archive,
        ownerUserId: SEED_DISPATCHER_ID,
        ownerPin: SEED_DEMO_PINS.dispatcher,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN_ROLE' });
    await expect(
      app.backup.restoreBackup({
        archiveBytes: created.archive,
        ownerUserId: SEED_OWNER_ID,
        ownerPin: '000000',
        fileName: 'manual.urbanti-backup',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PIN' });
    expect(await app.backup.listRestorePoints()).toEqual([]);
    const stillTwo = await app.uow.read((repos) =>
      repos.tickets.listByTrip(SEED_TENANT_ID, SEED_TRIP_FIXED_TOMORROW_ID),
    );
    expect(stillTwo).toHaveLength(2);

    const restored = await app.backup.restoreBackup({
      archiveBytes: created.archive,
      ownerUserId: SEED_OWNER_ID,
      ownerPin: SEED_DEMO_PINS.owner,
      fileName: 'manual.urbanti-backup',
    });
    expect(restored.metadata).toEqual(created.metadata);
    expect(restored.restorePointId).toBeTruthy();
    expect(restored.appliedMigrationIds).toEqual(created.metadata.migrationIds);

    const afterRestore = await app.uow.read((repos) =>
      repos.tickets.listByTrip(SEED_TENANT_ID, SEED_TRIP_FIXED_TOMORROW_ID),
    );
    expect(afterRestore).toHaveLength(1);
    expect(afterRestore[0]!.id).toBe(firstTicketId);

    const points = await app.backup.listRestorePoints();
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({
      tenantId: SEED_TENANT_ID,
      source: 'PRE_RESTORE',
    });
    expect(points[0]!.fileName).toMatch(/^urbanti-pre-restauracion-/);
    expect('archive' in points[0]!).toBe(false);
    expect(restored.restorePointId).toBe(points[0]!.id);

    const audits = await app.uow.read((repos) => repos.auditLogs.listByTenant(SEED_TENANT_ID, 50));
    const restoreAudits = audits.filter((entry) => entry.action === 'backup.restored');
    expect(restoreAudits).toHaveLength(1);
    expect(restoreAudits[0]).toMatchObject({
      actorUserId: SEED_OWNER_ID,
      entityType: 'backup',
      entityId: created.metadata.databaseSha256,
    });
    expect(restoreAudits[0]!.metadataJson).toContain(restored.restorePointId);
    expect(JSON.stringify(audits)).not.toContain(SEED_DEMO_PINS.owner);

    // Roll back using the stored PRE_RESTORE archive: second ticket returns.
    const entries = await restoreStore.list(SEED_TENANT_ID);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.archive).toBeInstanceOf(Uint8Array);
    const rollback = await app.backup.restoreBackup({
      archiveBytes: entries[0]!.archive,
      ownerUserId: SEED_OWNER_ID,
      ownerPin: SEED_DEMO_PINS.owner,
      fileName: entries[0]!.fileName,
    });
    expect(rollback.restorePointId).not.toBe(restored.restorePointId);
    const rolledBack = await app.uow.read((repos) =>
      repos.tickets.listByTrip(SEED_TENANT_ID, SEED_TRIP_FIXED_TOMORROW_ID),
    );
    expect(rolledBack).toHaveLength(2);
    expect(await app.backup.listRestorePoints()).toHaveLength(2);
  });

  it('attributes legacy CAJA-01 backups to the active main hub while keeping the terminal file name', async () => {
    const app = await createTestApp();
    await openDefaultShift(app);
    await issueTicket(app, 'CAJA-01', 1);

    const created = await app.backup.createBackup({ source: 'MANUAL' });
    expect(created.metadata).toMatchObject({
      tenantId: SEED_TENANT_ID,
      branchId: SEED_BRANCH_IDS.s0,
      branchCode: 'SUC-01',
      branchName: 'Terminal Matriz Morelia',
      branchResolution: 'MAIN_HUB_FALLBACK',
      terminalId: 'CAJA-01',
    });
    expect(created.fileName).toMatch(/^urbanti-backup-caja-01-\d{8}-\d{6}\.urbanti-backup$/);
    const parsed = await parseBackupArchive(created.archive);
    expect(parsed.metadata).toEqual(created.metadata);
  });

  it('restores a passphrase-encrypted backup and enforces restore point retention', async () => {
    const restoreStore = createMemoryRestorePointStore();
    const baseMetadata = (createdAt: string): BackupMetadata => ({
      ...sampleMetadata(),
      branchId: SEED_BRANCH_IDS.s0,
      branchCode: 'SUC-01',
      branchName: 'Terminal Matriz Morelia',
      terminalId: 'SUC-01',
      createdAt,
      formatVersion: 1,
      databaseBytes: SQLITE_BYTES.length,
      databaseSha256: 'b'.repeat(64),
    });
    for (let index = 0; index < 6; index += 1) {
      const createdAt = `2029-12-0${index + 1}T10:00:00.000Z`;
      await restoreStore.put({
        id: `00000000-0000-7000-8000-00000000000${index}`,
        tenantId: SEED_TENANT_ID,
        fileName: `old-${index}.urbanti-backup`,
        createdAt,
        source: 'PRE_RESTORE',
        metadata: baseMetadata(createdAt),
        archive: SQLITE_BYTES,
      });
    }

    const app = await createTestApp({ terminalId: 'SUC-01', restorePointStore: restoreStore });
    await app.openCashShift.execute({
      tenantId: SEED_TENANT_ID,
      terminalId: 'SUC-01',
      userId: SEED_DISPATCHER_ID,
      openingCashCents: 50_000,
    });
    const firstSale = await issueTicket(app, 'SUC-01', 1);
    const passphrase = 'respaldo-seguro-2027';
    const created = await app.backup.createBackup({ source: 'MANUAL', passphrase });
    expect(isEncryptedBackupArchive(created.archive)).toBe(true);

    await expect(
      app.backup.restoreBackup({
        archiveBytes: created.archive,
        ownerUserId: SEED_OWNER_ID,
        ownerPin: SEED_DEMO_PINS.owner,
      }),
    ).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });
    await expect(
      app.backup.restoreBackup({
        archiveBytes: created.archive,
        ownerUserId: SEED_OWNER_ID,
        ownerPin: SEED_DEMO_PINS.owner,
        passphrase: 'contrasena-equivocada',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PASSPHRASE' });
    // Failed decryption never consumes PIN attempts or creates restore points.
    expect(await app.backup.listRestorePoints()).toHaveLength(6);

    await issueTicket(app, 'SUC-01', 2);
    const restored = await app.backup.restoreBackup({
      archiveBytes: created.archive,
      ownerUserId: SEED_OWNER_ID,
      ownerPin: SEED_DEMO_PINS.owner,
      passphrase,
      fileName: created.fileName,
    });
    expect(restored.metadata).toEqual(created.metadata);
    const afterRestore = await app.uow.read((repos) =>
      repos.tickets.listByTrip(SEED_TENANT_ID, SEED_TRIP_FIXED_TOMORROW_ID),
    );
    expect(afterRestore).toHaveLength(1);
    expect(afterRestore[0]!.id).toBe(firstSale.tickets[0]!.id);

    const points = await app.backup.listRestorePoints();
    expect(points).toHaveLength(MAX_RESTORE_POINTS_PER_TENANT);
    expect(points[0]!.id).toBe(restored.restorePointId);
    expect(points.some((point) => point.id === '00000000-0000-7000-8000-000000000000')).toBe(false);
    expect(points.some((point) => point.id === '00000000-0000-7000-8000-000000000001')).toBe(false);

    const audits = await app.uow.read((repos) => repos.auditLogs.listByTenant(SEED_TENANT_ID, 50));
    expect(JSON.stringify(audits)).not.toContain(passphrase);
    expect(JSON.stringify(audits)).not.toContain(SEED_DEMO_PINS.owner);
  });

  it('rejects backups belonging to another tenant and corrupted SQLite databases without touching live data', async () => {
    const app = await createTestApp();
    await openDefaultShift(app);
    await issueTicket(app, 'CAJA-01', 1);
    const created = await app.backup.createBackup({ source: 'MANUAL' });
    const parsed = await parseBackupArchive(created.archive);

    const { formatVersion: _format, databaseBytes: _bytes, databaseSha256: _sha, ...baseMetadata } = created.metadata;
    const foreignArchive = await encodeBackupArchive({
      metadata: { ...baseMetadata, tenantId: '01999999-0000-7000-8000-000000000999' },
      databaseBytes: parsed.databaseBytes,
    });
    await expect(
      app.backup.restoreBackup({
        archiveBytes: foreignArchive.archive,
        ownerUserId: SEED_OWNER_ID,
        ownerPin: SEED_DEMO_PINS.owner,
      }),
    ).rejects.toMatchObject({ code: 'TENANT_MISMATCH' });

    const fkBroken = await modifyDatabase(
      parsed.databaseBytes,
      "PRAGMA foreign_keys = OFF; UPDATE tickets SET trip_id = 'missing-trip';",
    );
    await expect(
      validateBackupDatabase({
        databaseBytes: fkBroken,
        expectedTenantId: SEED_TENANT_ID,
        metadataMigrationIds: created.metadata.migrationIds,
      }),
    ).rejects.toMatchObject({ code: 'INTEGRITY_CHECK_FAILED' });

    const missingTable = await modifyDatabase(
      parsed.databaseBytes,
      'PRAGMA foreign_keys = OFF; DROP TABLE audit_logs;',
    );
    await expect(
      validateBackupDatabase({
        databaseBytes: missingTable,
        expectedTenantId: SEED_TENANT_ID,
        metadataMigrationIds: created.metadata.migrationIds,
      }),
    ).rejects.toMatchObject({ code: 'SCHEMA_INCOMPATIBLE' });

    await expect(
      validateBackupDatabase({
        databaseBytes: parsed.databaseBytes,
        expectedTenantId: SEED_TENANT_ID,
        metadataMigrationIds: created.metadata.migrationIds.slice(0, 2),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARCHIVE' });

    const corrupt = parsed.databaseBytes.slice();
    for (let index = 100; index < Math.min(corrupt.length, 600); index += 1) {
      corrupt[index] = 0xff;
    }
    await expect(
      validateBackupDatabase({
        databaseBytes: corrupt,
        expectedTenantId: SEED_TENANT_ID,
        metadataMigrationIds: created.metadata.migrationIds,
      }),
    ).rejects.toMatchObject({ code: 'INTEGRITY_CHECK_FAILED' });

    const live = await app.uow.read((repos) =>
      repos.tickets.listByTrip(SEED_TENANT_ID, SEED_TRIP_FIXED_TOMORROW_ID),
    );
    expect(live).toHaveLength(1);
    expect(await app.backup.listRestorePoints()).toEqual([]);
  });
});

describe('Deterministic Z-close backup', () => {
  it('saves a Z_CLOSE archive, marks backupExported and never blocks or mislabels cancelled/failed exports', async () => {
    const { platform, getSaved } = savingPlatform();
    const app = await createTestApp({ backupPlatform: platform });
    const shift = await openDefaultShift(app, 50_000);
    await issueTicket(app, 'CAJA-01', 1);
    await app.closeCashShift.execute({
      tenantId: SEED_TENANT_ID,
      shiftId: shift.id,
      userId: SEED_DISPATCHER_ID,
      declaredCashCents: 56_000,
    });

    const outcome = await runAutoBackupAfterShiftClose({
      backupService: app.backup,
      platform,
      markCashShiftBackup: app.markCashShiftBackup,
      tenantId: SEED_TENANT_ID,
      shiftId: shift.id,
      userId: SEED_DISPATCHER_ID,
    });
    expect(outcome).toMatchObject({
      attempted: true,
      saved: true,
      cancelled: false,
      error: null,
    });
    expect(outcome.fileName).toMatch(/^urbanti-corte-z-caja-01-/);
    expect(outcome.location).toContain('/media/usb/');
    expect(outcome.metadata?.source).toBe('Z_CLOSE');
    const saved = getSaved();
    expect(saved).not.toBeNull();
    const parsed = await parseBackupArchive(saved!.archive);
    expect(parsed.metadata.source).toBe('Z_CLOSE');

    const shiftAfter = await app.uow.read((repos) => repos.cashShifts.findById(SEED_TENANT_ID, shift.id));
    expect(shiftAfter?.backupExported).toBe(true);
    const audits = await app.uow.read((repos) => repos.auditLogs.listByTenant(SEED_TENANT_ID, 50));
    expect(audits.some((entry) => entry.action === 'cash_shift.backup_exported')).toBe(true);

    const cancelledApp = await createTestApp({
      backupPlatform: {
        async saveArchive({ fileName }) {
          return { saved: false, fileName, location: null };
        },
        async openArchive() {
          return null;
        },
      },
    });
    const cancelledShift = await openDefaultShift(cancelledApp, 50_000);
    await cancelledApp.closeCashShift.execute({
      tenantId: SEED_TENANT_ID,
      shiftId: cancelledShift.id,
      userId: SEED_DISPATCHER_ID,
      declaredCashCents: 50_000,
    });
    const cancelled = await runAutoBackupAfterShiftClose({
      backupService: cancelledApp.backup,
      platform: cancelledApp.backupPlatform,
      markCashShiftBackup: cancelledApp.markCashShiftBackup,
      tenantId: SEED_TENANT_ID,
      shiftId: cancelledShift.id,
      userId: SEED_DISPATCHER_ID,
    });
    expect(cancelled).toMatchObject({
      attempted: true,
      saved: false,
      cancelled: true,
      error: null,
    });
    const cancelledAfter = await cancelledApp.uow.read((repos) =>
      repos.cashShifts.findById(SEED_TENANT_ID, cancelledShift.id),
    );
    expect(cancelledAfter?.backupExported).toBe(false);

    const failingApp = await createTestApp({
      backupPlatform: {
        async saveArchive() {
          throw new Error('EACCES /private/usb/secret-path');
        },
        async openArchive() {
          return null;
        },
      },
    });
    const failingShift = await openDefaultShift(failingApp, 50_000);
    await failingApp.closeCashShift.execute({
      tenantId: SEED_TENANT_ID,
      shiftId: failingShift.id,
      userId: SEED_DISPATCHER_ID,
      declaredCashCents: 50_000,
    });
    const failed = await runAutoBackupAfterShiftClose({
      backupService: failingApp.backup,
      platform: failingApp.backupPlatform,
      markCashShiftBackup: failingApp.markCashShiftBackup,
      tenantId: SEED_TENANT_ID,
      shiftId: failingShift.id,
      userId: SEED_DISPATCHER_ID,
    });
    expect(failed).toMatchObject({
      attempted: true,
      saved: false,
      cancelled: false,
      error: 'No se pudo completar la operación de respaldo local. Intenta de nuevo.',
    });
    expect(failed.error).not.toContain('EACCES');
    expect(failed.error).not.toContain('/private');
    const failingAfter = await failingApp.uow.read((repos) =>
      repos.cashShifts.findById(SEED_TENANT_ID, failingShift.id),
    );
    expect(failingAfter?.backupExported).toBe(false);
    expect(describeBackupFailure(new BackupError('X', 'mensaje seguro'))).toBe('mensaje seguro');
  });
});
