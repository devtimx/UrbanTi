import type { MarkCashShiftBackupUseCase } from '@urbanti/shared-domain';
import { BackupError, type BackupMetadata } from './backup-format';
import type { BackupService } from './backup-service';
import type { BackupPlatform } from './platform-backup';

export interface AutoBackupOutcome {
  attempted: boolean;
  saved: boolean;
  cancelled: boolean;
  fileName: string | null;
  location: string | null;
  metadata: BackupMetadata | null;
  error: string | null;
}

/** Maps backup failures to safe end-user messages without paths or stack traces. */
export function describeBackupFailure(error: unknown): string {
  if (error instanceof BackupError) return error.message;
  return 'No se pudo completar la operación de respaldo local. Intenta de nuevo.';
}

/**
 * Deterministic Z-close backup: creates a hot backup, asks the operator where
 * to save it (USB/local/synced folder), and only marks the shift as exported
 * when the file was actually saved. Never throws so the Z close is not blocked.
 */
export async function runAutoBackupAfterShiftClose(input: {
  backupService: BackupService;
  platform: BackupPlatform;
  markCashShiftBackup: Pick<MarkCashShiftBackupUseCase, 'execute'>;
  tenantId: string;
  shiftId: string;
  userId: string;
}): Promise<AutoBackupOutcome> {
  let created;
  try {
    created = await input.backupService.createBackup({ source: 'Z_CLOSE', actorUserId: input.userId });
  } catch (error) {
    return {
      attempted: true,
      saved: false,
      cancelled: false,
      fileName: null,
      location: null,
      metadata: null,
      error: describeBackupFailure(error),
    };
  }

  try {
    const result = await input.platform.saveArchive({
      fileName: created.fileName,
      archive: created.archive,
    });
    if (!result.saved) {
      return {
        attempted: true,
        saved: false,
        cancelled: true,
        fileName: created.fileName,
        location: null,
        metadata: created.metadata,
        error: null,
      };
    }
    try {
      await input.markCashShiftBackup.execute({
        tenantId: input.tenantId,
        shiftId: input.shiftId,
        userId: input.userId,
        backupExported: true,
      });
    } catch {
      // The backup file is already safely saved; a failed marker update is surfaced via audit later.
    }
    return {
      attempted: true,
      saved: true,
      cancelled: false,
      fileName: result.fileName || created.fileName,
      location: result.location,
      metadata: created.metadata,
      error: null,
    };
  } catch (error) {
    return {
      attempted: true,
      saved: false,
      cancelled: false,
      fileName: created.fileName,
      location: null,
      metadata: created.metadata,
      error: describeBackupFailure(error),
    };
  }
}
