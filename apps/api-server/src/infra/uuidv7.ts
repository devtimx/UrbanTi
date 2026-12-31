import { randomFillSync } from 'node:crypto';
import type { IdGenerator } from '@urbanti/shared-domain';

/**
 * RFC 9562 UUIDv7 generator (48-bit unix ms + version + 12-bit monotonic
 * sequence + random bits). The API uses it for audit/conflict IDs so
 * lexicographic order matches creation order.
 */
export function createUuidV7Generator(now: () => Date = () => new Date()): IdGenerator {
  let lastMs = -1;
  let sequence = 0;

  return {
    next(): string {
      const requestedMs = Math.max(0, Math.trunc(now().getTime()));
      if (requestedMs <= lastMs) {
        sequence += 1;
        if (sequence > 0x0fff) {
          lastMs += 1;
          sequence = 0;
        }
      } else {
        lastMs = requestedMs;
        sequence = 0;
      }

      const bytes = new Uint8Array(16);
      let timestamp = BigInt(lastMs);
      for (let index = 5; index >= 0; index -= 1) {
        bytes[index] = Number(timestamp & 0xffn);
        timestamp >>= 8n;
      }
      randomFillSync(bytes, 6, 10);
      bytes[6] = 0x70 | ((sequence >> 8) & 0x0f);
      bytes[7] = sequence & 0xff;
      bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

      const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },
  };
}
