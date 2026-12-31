import type { PinHasher } from '@urbanti/shared-domain';

const HASH_ALGORITHM = 'pbkdf2_sha256';
const DEFAULT_ITERATIONS = 600_000;
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 10_000_000;
const SALT_BYTES = 16;
const DERIVED_BITS = 256;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export interface Pbkdf2Options {
  /** Override only for tests; production must keep the OWASP-aligned 600k default. */
  iterations?: number;
}

export interface ParsedPbkdf2Hash {
  iterations: number;
  salt: Uint8Array;
  hash: Uint8Array;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array | null {
  if (value.length === 0 || !BASE64_PATTERN.test(value)) return null;
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

function timingSafeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left[index]! ^ right[index]!;
  }
  return diff === 0;
}

/** Strictly parses `pbkdf2_sha256$<iterations>$<saltB64>$<hashB64>`; rejects weak or malformed hashes. */
export function parsePbkdf2Hash(encoded: string): ParsedPbkdf2Hash | null {
  const parts = encoded.split('$');
  if (parts.length !== 4 || parts[0] !== HASH_ALGORITHM) return null;
  const iterationsText = parts[1] ?? '';
  if (!/^[1-9]\d*$/.test(iterationsText)) return null;
  const iterations = Number(iterationsText);
  if (!Number.isSafeInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) return null;

  const salt = base64ToBytes(parts[2] ?? '');
  const hash = base64ToBytes(parts[3] ?? '');
  if (!salt || salt.length < SALT_BYTES || !hash || hash.length !== DERIVED_BITS / 8) return null;
  return { iterations, salt, hash };
}

async function deriveBits(pin: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('WebCrypto is not available for PIN hashing');
  const keyMaterial = await subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits(
    { name: 'PBKDF2', salt: new Uint8Array(salt), iterations, hash: 'SHA-256' },
    keyMaterial,
    DERIVED_BITS,
  );
  return new Uint8Array(bits);
}

/**
 * PBKDF2-SHA256 PIN hasher backed by WebCrypto (works in browser, PWA, Tauri
 * webview and Node tests). Hash format: `pbkdf2_sha256$iterations$saltB64$hashB64`.
 */
export function createWebCryptoPinHasher(options: Pbkdf2Options = {}): PinHasher {
  const requestedIterations = options.iterations ?? DEFAULT_ITERATIONS;
  if (!Number.isInteger(requestedIterations) || requestedIterations < MIN_ITERATIONS) {
    throw new Error(`PBKDF2 iterations must be an integer >= ${MIN_ITERATIONS}`);
  }
  return {
    async hash(pin: string): Promise<string> {
      const salt = new Uint8Array(SALT_BYTES);
      globalThis.crypto.getRandomValues(salt);
      const derived = await deriveBits(pin, salt, requestedIterations);
      return `${HASH_ALGORITHM}$${requestedIterations}$${bytesToBase64(salt)}$${bytesToBase64(derived)}`;
    },
    async verify(pin: string, encodedHash: string): Promise<boolean> {
      const parsed = parsePbkdf2Hash(encodedHash);
      if (!parsed) return false;
      try {
        const actual = await deriveBits(pin, parsed.salt, parsed.iterations);
        return timingSafeEqual(actual, parsed.hash);
      } catch {
        return false;
      }
    },
  };
}
