import { pbkdf2 as pbkdf2Callback, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PinHasher } from '@urbanti/shared-domain';

const HASH_ALGORITHM = 'pbkdf2_sha256';
const DEFAULT_ITERATIONS = 600_000;
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 10_000_000;
const SALT_BYTES = 16;
const DERIVED_BYTES = 32;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export interface NodePbkdf2Options {
  /** Override only for tests; production keeps the OWASP-aligned 600k default. */
  iterations?: number;
}

export interface ParsedPbkdf2Hash {
  iterations: number;
  salt: Buffer;
  hash: Buffer;
}

function decodeBase64(value: string): Buffer | null {
  if (value.length === 0 || !BASE64_PATTERN.test(value)) return null;
  return Buffer.from(value, 'base64');
}

/** Strictly parses `pbkdf2_sha256$<iterations>$<saltB64>$<hashB64>`; rejects weak or malformed hashes. */
export function parsePbkdf2Hash(encoded: string): ParsedPbkdf2Hash | null {
  const parts = encoded.split('$');
  if (parts.length !== 4 || parts[0] !== HASH_ALGORITHM) return null;

  const iterationsText = parts[1] ?? '';
  if (!/^[1-9]\d*$/.test(iterationsText)) return null;
  const iterations = Number(iterationsText);
  if (!Number.isSafeInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) return null;

  const salt = decodeBase64(parts[2] ?? '');
  const hash = decodeBase64(parts[3] ?? '');
  if (!salt || salt.length < SALT_BYTES || !hash || hash.length !== DERIVED_BYTES) return null;
  return { iterations, salt, hash };
}

function derivePin(pin: string, salt: Buffer, iterations: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    pbkdf2Callback(pin, salt, iterations, DERIVED_BYTES, 'sha256', (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });
}

/**
 * PBKDF2-SHA256 PIN hasher for the Node API. Compatible byte-for-byte with the
 * WebCrypto client implementation so PINs enrolled offline verify in the cloud.
 */
export function createNodePinHasher(options: NodePbkdf2Options = {}): PinHasher {
  const requestedIterations = options.iterations ?? DEFAULT_ITERATIONS;
  if (!Number.isInteger(requestedIterations) || requestedIterations < MIN_ITERATIONS) {
    throw new Error(`PBKDF2 iterations must be an integer >= ${MIN_ITERATIONS}`);
  }

  return {
    async hash(pin: string): Promise<string> {
      const salt = randomBytes(SALT_BYTES);
      const derived = await derivePin(pin, salt, requestedIterations);
      return `${HASH_ALGORITHM}$${requestedIterations}$${salt.toString('base64')}$${derived.toString('base64')}`;
    },
    async verify(pin: string, encodedHash: string): Promise<boolean> {
      const parsed = parsePbkdf2Hash(encodedHash);
      if (!parsed) return false;
      try {
        const actual = await derivePin(pin, parsed.salt, parsed.iterations);
        return actual.length === parsed.hash.length && timingSafeEqual(actual, parsed.hash);
      } catch {
        return false;
      }
    },
  };
}
