import type { IdGenerator } from '@urbanti/shared-domain';

/**
 * RFC 9562 UUIDv7: 48-bit Unix ms timestamp + version 7 + 12-bit monotonic
 * sequence (rand_a) + 62 random bits. Keeping the sequence inside the same
 * millisecond guarantees lexicographically increasing, time-ordered IDs, which
 * audit-log ordering and PowerSync conflict resolution rely on.
 */
export function generateUuidV7(nowMs: number = Date.now(), sequence = 0): string {
  const bytes = new Uint8Array(16);
  let timestamp = BigInt(Math.max(0, Math.trunc(nowMs)));
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = Number(timestamp & 0xffn);
    timestamp >>= 8n;
  }
  const random = new Uint8Array(10);
  globalThis.crypto.getRandomValues(random);
  bytes.set(random, 6);

  const seq = sequence & 0x0fff;
  bytes[6] = 0x70 | ((seq >> 8) & 0x0f);
  bytes[7] = seq & 0xff;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createIdGenerator(now: () => Date = () => new Date()): IdGenerator {
  let lastMs = -1;
  let sequence = 0;
  return {
    next(): string {
      const requestedMs = Math.max(0, Math.trunc(now().getTime()));
      if (requestedMs <= lastMs) {
        sequence += 1;
        if (sequence > 0x0fff) {
          // Sequence exhausted inside one millisecond: borrow the next ms to stay monotonic.
          lastMs += 1;
          sequence = 0;
          return generateUuidV7(lastMs, sequence);
        }
      } else {
        lastMs = requestedMs;
        sequence = 0;
      }
      return generateUuidV7(lastMs, sequence);
    },
  };
}
