import { z } from 'zod';
import { hasSqliteHeader } from '@/db/executor';

export const BACKUP_FORMAT_VERSION = 1 as const;
export const BACKUP_SCHEMA_VERSION = '1.1.0';
export const BACKUP_MAGIC = 'URBANTI_BACKUP_V1\n';
export const BACKUP_FILE_EXTENSION = 'urbanti-backup';
export const BACKUP_SOURCES = ['MANUAL', 'Z_CLOSE', 'PRE_RESTORE'] as const;
export type BackupSource = (typeof BACKUP_SOURCES)[number];

export class BackupError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

const isoDateTime = z
  .string()
  .min(1)
  .refine((value) => Number.isFinite(Date.parse(value)), 'Expected an ISO-8601 timestamp');

export const backupMetadataSchema = z
  .object({
    formatVersion: z.literal(BACKUP_FORMAT_VERSION),
    tenantId: z.string().trim().min(1).max(128),
    branchId: z.string().trim().min(1).max(128).nullable(),
    branchCode: z.string().trim().min(1).max(64).nullable(),
    branchName: z.string().trim().min(1).max(160).nullable(),
    terminalId: z.string().trim().min(1).max(64),
    createdAt: isoDateTime,
    source: z.enum(BACKUP_SOURCES),
    databaseBytes: z.number().int().positive(),
    databaseSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/, 'Expected lowercase SHA-256 hex digest'),
    migrationIds: z.array(z.string().min(1)).min(1),
    schemaVersion: z.string().min(1).max(64),
  })
  .strict();
export type BackupMetadata = z.infer<typeof backupMetadataSchema>;

export interface ParsedBackupArchive {
  metadata: BackupMetadata;
  databaseBytes: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const MAGIC_BYTES = encoder.encode(BACKUP_MAGIC);

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function writeUint32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  out[0] = (value >>> 24) & 0xff;
  out[1] = (value >>> 16) & 0xff;
  out[2] = (value >>> 8) & 0xff;
  out[3] = value & 0xff;
  return out;
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) << 24) |
    ((bytes[offset + 1] ?? 0) << 16) |
    ((bytes[offset + 2] ?? 0) << 8) |
    (bytes[offset + 3] ?? 0)
  ) >>> 0;
}

export async function encodeBackupArchive(input: {
  metadata: Omit<BackupMetadata, 'formatVersion' | 'databaseBytes' | 'databaseSha256'>;
  databaseBytes: Uint8Array;
}): Promise<{ archive: Uint8Array; metadata: BackupMetadata }> {
  const metadata: BackupMetadata = {
    ...input.metadata,
    formatVersion: BACKUP_FORMAT_VERSION,
    databaseBytes: input.databaseBytes.length,
    databaseSha256: await sha256Hex(input.databaseBytes),
  };
  const metadataBytes = encoder.encode(JSON.stringify(metadata));
  const prefixLength = MAGIC_BYTES.length + 4 + metadataBytes.length;
  const archive = new Uint8Array(prefixLength + input.databaseBytes.length);
  archive.set(MAGIC_BYTES, 0);
  archive.set(writeUint32(metadataBytes.length), MAGIC_BYTES.length);
  archive.set(metadataBytes, MAGIC_BYTES.length + 4);
  archive.set(input.databaseBytes, prefixLength);
  return { archive, metadata };
}

export async function parseBackupArchive(bytes: Uint8Array): Promise<ParsedBackupArchive> {
  if (bytes.length <= MAGIC_BYTES.length + 4) {
    throw new BackupError('INVALID_ARCHIVE', 'El archivo de respaldo está incompleto o dañado.');
  }
  for (let index = 0; index < MAGIC_BYTES.length; index += 1) {
    if (bytes[index] !== MAGIC_BYTES[index]) {
      throw new BackupError('INVALID_ARCHIVE', 'El archivo no tiene el formato de respaldo de UrbanTi (.urbanti-backup).');
    }
  }

  const lengthOffset = MAGIC_BYTES.length;
  const metadataLength = readUint32(bytes, lengthOffset);
  const metadataStart = lengthOffset + 4;
  const metadataEnd = metadataStart + metadataLength;
  if (metadataLength <= 0 || metadataEnd > bytes.length) {
    throw new BackupError('INVALID_ARCHIVE', 'El encabezado del respaldo está dañado.');
  }

  let metadataJson: unknown;
  try {
    metadataJson = JSON.parse(decoder.decode(bytes.slice(metadataStart, metadataEnd)));
  } catch {
    throw new BackupError('INVALID_ARCHIVE', 'Los metadatos del respaldo no son JSON válido.');
  }

  const parsed = backupMetadataSchema.safeParse(metadataJson);
  if (!parsed.success) {
    throw new BackupError('INVALID_ARCHIVE', 'Los metadatos del respaldo no son compatibles con esta versión de UrbanTi.');
  }
  const metadata = parsed.data;
  const databaseBytes = bytes.slice(metadataEnd);

  if (databaseBytes.length !== metadata.databaseBytes) {
    throw new BackupError('INVALID_ARCHIVE', 'El tamaño de la base dentro del respaldo no coincide con sus metadatos.');
  }
  if (!hasSqliteHeader(databaseBytes)) {
    throw new BackupError('INVALID_ARCHIVE', 'El contenido del respaldo no es una base SQLite válida.');
  }
  const digest = await sha256Hex(databaseBytes);
  if (digest !== metadata.databaseSha256) {
    throw new BackupError('INTEGRITY_CHECK_FAILED', 'La suma SHA-256 del respaldo no coincide; el archivo fue alterado o está dañado.');
  }
  return { metadata, databaseBytes };
}

export function suggestedBackupFileName(input: {
  branchCode: string | null;
  branchName: string | null;
  terminalId: string;
  createdAt: string;
  source: BackupSource;
}): string {
  const rawLabel = input.branchCode ?? input.branchName ?? input.terminalId;
  const slug = rawLabel
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'terminal';
  const stamp = input.createdAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-').replace('Z', '');
  const prefix = input.source === 'Z_CLOSE' ? 'urbanti-corte-z' : input.source === 'PRE_RESTORE' ? 'urbanti-pre-restauracion' : 'urbanti-backup';
  return `${prefix}-${slug}-${stamp}.${BACKUP_FILE_EXTENSION}`;
}
