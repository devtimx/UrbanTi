import { z } from 'zod';
import { hasSqliteHeader } from '@/db/executor';

export const BACKUP_FORMAT_VERSION = 1 as const;
export const BACKUP_SCHEMA_VERSION = '1.1.0';
export const BACKUP_MAGIC = 'URBANTI_BACKUP_V1\n';
export const BACKUP_ENCRYPTED_MAGIC = 'URBANTI_BACKUP_ENC_V1\n';
export const BACKUP_FILE_EXTENSION = 'urbanti-backup';
export const BACKUP_SOURCES = ['MANUAL', 'Z_CLOSE', 'PRE_RESTORE'] as const;
export type BackupSource = (typeof BACKUP_SOURCES)[number];

/** PBKDF2-SHA256 iterations used for optional passphrase-encrypted archives. */
export const BACKUP_ENCRYPTION_ITERATIONS = 210_000;
const MIN_BACKUP_ENCRYPTION_ITERATIONS = 10_000;
const MAX_BACKUP_ENCRYPTION_ITERATIONS = 2_000_000;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
export const MIN_BACKUP_PASSPHRASE_LENGTH = 8;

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
    /** How the branch was resolved for legacy terminals such as `CAJA-01`. */
    branchResolution: z.enum(['TERMINAL', 'MAIN_HUB_FALLBACK', 'UNASSIGNED']).optional(),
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
const ENCRYPTED_MAGIC_BYTES = encoder.encode(BACKUP_ENCRYPTED_MAGIC);

export interface BackupCryptoOptions {
  /** Optional passphrase; when set (non-empty) the database payload is AES-256-GCM encrypted. */
  passphrase?: string | null;
}

function startsWithBytes(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix[index]) return false;
  }
  return true;
}

export function isEncryptedBackupArchive(bytes: Uint8Array): boolean {
  return startsWithBytes(bytes, ENCRYPTED_MAGIC_BYTES);
}

async function deriveBackupKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase) as unknown as BufferSource,
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as unknown as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function decodeMetadataBytes(metadataBytes: Uint8Array): BackupMetadata {
  let metadataJson: unknown;
  try {
    metadataJson = JSON.parse(decoder.decode(metadataBytes));
  } catch {
    throw new BackupError('INVALID_ARCHIVE', 'Los metadatos del respaldo no son JSON válido.');
  }
  const parsed = backupMetadataSchema.safeParse(metadataJson);
  if (!parsed.success) {
    throw new BackupError('INVALID_ARCHIVE', 'Los metadatos del respaldo no son compatibles con esta versión de UrbanTi.');
  }
  return parsed.data;
}

function validateDatabasePayload(metadata: BackupMetadata, databaseBytes: Uint8Array): void {
  if (databaseBytes.length !== metadata.databaseBytes) {
    throw new BackupError('INVALID_ARCHIVE', 'El tamaño de la base dentro del respaldo no coincide con sus metadatos.');
  }
  if (!hasSqliteHeader(databaseBytes)) {
    throw new BackupError('INVALID_ARCHIVE', 'El contenido del respaldo no es una base SQLite válida.');
  }
}

function normalizePassphrase(passphrase: string | null | undefined): string | null {
  if (typeof passphrase !== 'string') return null;
  const trimmed = passphrase.trim();
  return trimmed.length > 0 ? trimmed : null;
}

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

export async function encodeBackupArchive(
  input: {
    metadata: Omit<BackupMetadata, 'formatVersion' | 'databaseBytes' | 'databaseSha256'>;
    databaseBytes: Uint8Array;
  },
  options: BackupCryptoOptions = {},
): Promise<{ archive: Uint8Array; metadata: BackupMetadata }> {
  const metadata: BackupMetadata = {
    ...input.metadata,
    formatVersion: BACKUP_FORMAT_VERSION,
    databaseBytes: input.databaseBytes.length,
    databaseSha256: await sha256Hex(input.databaseBytes),
  };
  const metadataBytes = encoder.encode(JSON.stringify(metadata));
  const passphrase = normalizePassphrase(options.passphrase);

  if (!passphrase) {
    const prefixLength = MAGIC_BYTES.length + 4 + metadataBytes.length;
    const archive = new Uint8Array(prefixLength + input.databaseBytes.length);
    archive.set(MAGIC_BYTES, 0);
    archive.set(writeUint32(metadataBytes.length), MAGIC_BYTES.length);
    archive.set(metadataBytes, MAGIC_BYTES.length + 4);
    archive.set(input.databaseBytes, prefixLength);
    return { archive, metadata };
  }

  if (passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new BackupError(
      'WEAK_PASSPHRASE',
      `La contraseña de cifrado debe tener al menos ${MIN_BACKUP_PASSPHRASE_LENGTH} caracteres.`,
    );
  }
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const key = await deriveBackupKey(passphrase, salt, BACKUP_ENCRYPTION_ITERATIONS);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: iv as unknown as BufferSource,
        additionalData: metadataBytes as unknown as BufferSource,
      },
      key,
      input.databaseBytes as unknown as BufferSource,
    ),
  );

  const prefixLength = ENCRYPTED_MAGIC_BYTES.length + 4 + metadataBytes.length + 4 + SALT_LENGTH + IV_LENGTH;
  const archive = new Uint8Array(prefixLength + ciphertext.length);
  let offset = 0;
  archive.set(ENCRYPTED_MAGIC_BYTES, offset);
  offset += ENCRYPTED_MAGIC_BYTES.length;
  archive.set(writeUint32(metadataBytes.length), offset);
  offset += 4;
  archive.set(metadataBytes, offset);
  offset += metadataBytes.length;
  archive.set(writeUint32(BACKUP_ENCRYPTION_ITERATIONS), offset);
  offset += 4;
  archive.set(salt, offset);
  offset += SALT_LENGTH;
  archive.set(iv, offset);
  offset += IV_LENGTH;
  archive.set(ciphertext, offset);
  return { archive, metadata };
}

export async function parseBackupArchive(
  bytes: Uint8Array,
  options: BackupCryptoOptions = {},
): Promise<ParsedBackupArchive> {
  const encrypted = isEncryptedBackupArchive(bytes);
  const magicBytes = encrypted ? ENCRYPTED_MAGIC_BYTES : MAGIC_BYTES;
  if (!startsWithBytes(bytes, magicBytes)) {
    throw new BackupError('INVALID_ARCHIVE', 'El archivo no tiene el formato de respaldo de UrbanTi (.urbanti-backup).');
  }
  if (bytes.length <= magicBytes.length + 4) {
    throw new BackupError('INVALID_ARCHIVE', 'El archivo de respaldo está incompleto o dañado.');
  }

  const lengthOffset = magicBytes.length;
  const metadataLength = readUint32(bytes, lengthOffset);
  const metadataStart = lengthOffset + 4;
  const metadataEnd = metadataStart + metadataLength;
  if (metadataLength <= 0 || metadataEnd > bytes.length) {
    throw new BackupError('INVALID_ARCHIVE', 'El encabezado del respaldo está dañado.');
  }
  const metadataBytes = bytes.slice(metadataStart, metadataEnd);
  const metadata = decodeMetadataBytes(metadataBytes);

  let databaseBytes: Uint8Array;
  if (encrypted) {
    const cryptoHeaderEnd = metadataEnd + 4 + SALT_LENGTH + IV_LENGTH;
    if (cryptoHeaderEnd > bytes.length) {
      throw new BackupError('INVALID_ARCHIVE', 'El encabezado cifrado del respaldo está incompleto.');
    }
    const iterations = readUint32(bytes, metadataEnd);
    if (
      iterations < MIN_BACKUP_ENCRYPTION_ITERATIONS ||
      iterations > MAX_BACKUP_ENCRYPTION_ITERATIONS
    ) {
      throw new BackupError('INVALID_ARCHIVE', 'Los parámetros de cifrado del respaldo no son válidos.');
    }
    const passphrase = normalizePassphrase(options.passphrase);
    if (!passphrase) {
      throw new BackupError('PASSPHRASE_REQUIRED', 'El respaldo está cifrado; ingresa la contraseña para continuar.');
    }
    const salt = bytes.slice(metadataEnd + 4, metadataEnd + 4 + SALT_LENGTH);
    const iv = bytes.slice(metadataEnd + 4 + SALT_LENGTH, cryptoHeaderEnd);
    const ciphertext = bytes.slice(cryptoHeaderEnd);
    if (ciphertext.length < GCM_TAG_LENGTH) {
      throw new BackupError('INVALID_ARCHIVE', 'El contenido cifrado del respaldo está incompleto.');
    }
    const key = await deriveBackupKey(passphrase, salt, iterations);
    let plaintext: ArrayBuffer;
    try {
      plaintext = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: iv as unknown as BufferSource,
          additionalData: metadataBytes as unknown as BufferSource,
        },
        key,
        ciphertext as unknown as BufferSource,
      );
    } catch {
      throw new BackupError(
        'INVALID_PASSPHRASE',
        'No se pudo descifrar el respaldo; la contraseña es incorrecta o el archivo fue alterado.',
      );
    }
    databaseBytes = new Uint8Array(plaintext);
  } else {
    databaseBytes = bytes.slice(metadataEnd);
  }

  validateDatabasePayload(metadata, databaseBytes);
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
