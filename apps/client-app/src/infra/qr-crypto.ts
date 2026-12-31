import { base64UrlToBytes, bytesToBase64Url, type QrTokenSigner, type QrTokenVerifier } from '@urbanti/shared-domain';

const QR_SECRET_STORAGE_KEY = 'urbanti.qr.secret.v1';
const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  return bytesToBase64Url(bytes);
}

function fromBase64Url(value: string): Uint8Array {
  return base64UrlToBytes(value);
}

async function importHmacKey(secret: Uint8Array): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    'raw',
    secret as unknown as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

export function createWebCryptoQrSigner(secret: Uint8Array): QrTokenSigner & QrTokenVerifier {
  let keyPromise: Promise<CryptoKey> | null = null;
  const getKey = () => {
    keyPromise ??= importHmacKey(secret);
    return keyPromise;
  };

  return {
    async sign(data: string): Promise<string> {
      const key = await getKey();
      const signature = await globalThis.crypto.subtle.sign('HMAC', key, encoder.encode(data));
      return toBase64Url(new Uint8Array(signature));
    },
    async verify(data: string, signature: string): Promise<boolean> {
      try {
        const key = await getKey();
        return await globalThis.crypto.subtle.verify(
          'HMAC',
          key,
          fromBase64Url(signature) as unknown as BufferSource,
          encoder.encode(data),
        );
      } catch {
        return false;
      }
    },
  };
}

/**
 * Local device secret for signing offline ticket QRs. Stored in localStorage
 * for Phase 1; production tenant secrets arrive from secure provisioning.
 */
export function getOrCreateLocalQrSecret(storage?: Pick<Storage, 'getItem' | 'setItem'>): Uint8Array {
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    if (target) {
      const existing = target.getItem(QR_SECRET_STORAGE_KEY);
      if (existing) {
        const bytes = fromBase64Url(existing);
        if (bytes.length === 32) return bytes;
      }
      const secret = new Uint8Array(32);
      globalThis.crypto.getRandomValues(secret);
      target.setItem(QR_SECRET_STORAGE_KEY, toBase64Url(secret));
      return secret;
    }
  } catch {
    // Fall through to an ephemeral per-session secret when storage is blocked.
  }
  const ephemeral = new Uint8Array(32);
  globalThis.crypto.getRandomValues(ephemeral);
  return ephemeral;
}
