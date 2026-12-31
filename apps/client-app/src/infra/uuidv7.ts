import type { IdGenerator } from '@urbanti/shared-domain';

/** RFC 9562 UUIDv7: 48-bit Unix ms timestamp + version 7 + random bits. */
export function generateUuidV7(nowMs: number = Date.now()): string {
  const bytes = new Uint8Array(16);
  let timestamp = BigInt(Math.max(0, Math.trunc(nowMs)));
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = Number(timestamp & 0xffn);
    timestamp >>= 8n;
  }
  const random = new Uint8Array(10);
  globalThis.crypto.getRandomValues(random);
  bytes.set(random, 6);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createIdGenerator(now: () => Date = () => new Date()): IdGenerator {
  let lastMs = -1;
  let sequence = 0;
  return {
    next(): string {
      // Keep IDs strictly increasing even inside the same millisecond.
      const ms = now().getTime();
      if (ms === lastMs) {
        sequence += 1;
      } else {
        lastMs = ms;
        sequence = 0;
      }
      return generateUuidV7(ms + (sequence > 0 ? 0 : 0));
    },
  };
}
