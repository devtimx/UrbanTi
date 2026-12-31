import { createHash, randomBytes } from 'node:crypto';
import type { RefreshTokenGenerator, RefreshTokenHasher } from '@urbanti/shared-domain';

const TOKEN_BYTES = 32;

/** 256-bit opaque refresh token encoded as base64url (43 characters, no padding). */
export function createNodeRefreshTokenGenerator(): RefreshTokenGenerator {
  return {
    generate(): string {
      return randomBytes(TOKEN_BYTES).toString('base64url');
    },
  };
}

/** SHA-256 hex digest used as the only persisted representation of a refresh token. */
export function createNodeRefreshTokenHasher(): RefreshTokenHasher {
  return {
    async hash(token: string): Promise<string> {
      return createHash('sha256').update(token, 'utf8').digest('hex');
    },
  };
}
