import { createHmac } from 'node:crypto';
import type { QrTokenSigner } from '@urbanti/shared-domain';

/** HMAC-SHA256 QR signer for server-side QR reissue on sync conflict resolution. */
export function createNodeQrTokenSigner(secret: string): QrTokenSigner {
  if (secret.length < 32) {
    throw new Error('QR signing secret must be at least 32 characters');
  }
  return {
    async sign(data: string): Promise<string> {
      return createHmac('sha256', secret).update(data).digest('base64url');
    },
  };
}
