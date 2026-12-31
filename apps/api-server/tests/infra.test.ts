import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { issueTicketQrToken, verifyTicketQrToken } from '@urbanti/shared-domain';
import { createAccessTokenService } from '../src/auth/token-service';
import { createNodePinHasher, parsePbkdf2Hash } from '../src/infra/pin-pbkdf2';
import { createNodeQrTokenSigner } from '../src/infra/qr-token';
import { createNodeRefreshTokenGenerator, createNodeRefreshTokenHasher } from '../src/infra/refresh-token';
import { createUuidV7Generator } from '../src/infra/uuidv7';

const JWT_SECRET = 'test-jwt-secret-0123456789abcdef-0123456789';

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('Node UUIDv7 generator', () => {
  it('emits RFC 9562 UUIDv7 values in strictly increasing order even at a fixed clock', () => {
    const fixed = new Date('2030-01-15T10:00:00.000Z');
    const generator = createUuidV7Generator(() => fixed);
    const ids = Array.from({ length: 5000 }, () => generator.next());

    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(UUID_V7_PATTERN);
    const sorted = [...ids].sort((a, b) => a.localeCompare(b));
    expect(sorted).toEqual(ids);
  });

  it('encodes the current unix millisecond timestamp', () => {
    const fixed = new Date('2030-01-15T10:00:00.000Z');
    const generator = createUuidV7Generator(() => fixed);
    const id = generator.next();
    const timestampHex = id.replaceAll('-', '').slice(0, 12);
    expect(Number.parseInt(timestampHex, 16)).toBe(fixed.getTime());
  });
});

describe('Node PBKDF2 PIN hasher', () => {
  const hasher = createNodePinHasher({ iterations: 100_000 });

  it('hashes and verifies a PIN with a salted PBKDF2-SHA256 format', async () => {
    const encoded = await hasher.hash('135790');
    expect(encoded).toMatch(/^pbkdf2_sha256\$100000\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(await hasher.verify('135790', encoded)).toBe(true);
    expect(await hasher.verify('000000', encoded)).toBe(false);

    const second = await hasher.hash('135790');
    expect(second).not.toBe(encoded);
    expect(await hasher.verify('135790', second)).toBe(true);
  });

  it('verifies the precomputed demo seed hashes byte-for-byte', async () => {
    const demoHash =
      'pbkdf2_sha256$600000$pB4JbZwLAWc9+haoNxv3vQ==$NVEhQsuzmDjeqlSScuz8dQy2O/qDVr8BfliV/MuV4Os=';
    expect(await hasher.verify('135790', demoHash)).toBe(true);
    expect(await hasher.verify('246810', demoHash)).toBe(false);
  });

  it('rejects malformed, weak or tampered hashes safely', async () => {
    expect(parsePbkdf2Hash('plain-text')).toBeNull();
    expect(parsePbkdf2Hash('pbkdf2_sha256$1000$c2FsdHNhbHRzYWx0c2FsdA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=')).toBeNull();
    expect(parsePbkdf2Hash('pbkdf2_sha256$100000$not-base64!$AAAA')).toBeNull();
    expect(await hasher.verify('135790', 'pbkdf2_sha256$100000$bad$bad')).toBe(false);
    expect(await hasher.verify('135790', '')).toBe(false);
    expect(() => createNodePinHasher({ iterations: 1000 })).toThrow(/PBKDF2 iterations/);
  });
});

describe('Node QR token signer', () => {
  const secret = 'test-qr-signing-secret-0123456789abcdef';

  it('requires a strong signing secret', () => {
    expect(() => createNodeQrTokenSigner('too-short')).toThrow(/at least 32/);
  });

  it('signs and verifies ticket QR tokens with HMAC-SHA256', async () => {
    const signer = createNodeQrTokenSigner(secret);
    const token = await issueTicketQrToken(
      {
        v: 1,
        tid: 'tenant-1',
        tk: 'ticket-1',
        tr: 'trip-1',
        sn: 3,
        os: 's0',
        ds: 's3',
        folio: 'CAJA-01-FAC-000003',
        iat: '2030-01-15T10:00:00.000Z',
      },
      signer,
    );
    expect(token.startsWith('URBT1.')).toBe(true);
    const verifier = {
      async verify(data: string, signature: string): Promise<boolean> {
        const expected = createHmac('sha256', secret).update(data).digest('base64url');
        return expected === signature;
      },
    };
    const payload = await verifyTicketQrToken(token, verifier);
    expect(payload).toMatchObject({ tk: 'ticket-1', sn: 3, folio: 'CAJA-01-FAC-000003' });

    const tampered = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
    await expect(verifyTicketQrToken(tampered, verifier)).rejects.toMatchObject({ code: 'INVALID_QR_TOKEN' });
  });
});

describe('Node refresh token generator and hasher', () => {
  it('generates unique 256-bit base64url opaque tokens', () => {
    const generator = createNodeRefreshTokenGenerator();
    const tokens = Array.from({ length: 500 }, () => generator.generate());
    expect(new Set(tokens).size).toBe(tokens.length);
    for (const token of tokens) {
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    }
  });

  it('hashes tokens deterministically as SHA-256 hex without exposing the raw value', async () => {
    const hasher = createNodeRefreshTokenHasher();
    const token = 'A'.repeat(43);
    const first = await hasher.hash(token);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(first).toBe(await hasher.hash(token));
    expect(first).not.toBe(token);
    expect(first).not.toContain(token);
    expect(await hasher.hash('B'.repeat(43))).not.toBe(first);
  });
});

describe('Access token service (jose HS256)', () => {
  const baseConfig = {
    secret: JWT_SECRET,
    issuer: 'urbanti-api',
    audience: 'urbanti',
    ttlSeconds: 120,
  };

  it('issues and verifies a token with signed tenant, role and terminal claims', async () => {
    const now = new Date('2030-01-15T10:00:00.000Z');
    const service = createAccessTokenService({ ...baseConfig, now: () => now });
    const issued = await service.issue({
      userId: 'user-1',
      tenantId: 'tenant-1',
      role: 'DISPATCHER',
      terminalId: 'CAJA-01',
    });
    expect(issued.token.split('.')).toHaveLength(3);
    expect(issued.expiresInSeconds).toBe(120);
    expect(issued.expiresAt).toBe('2030-01-15T10:02:00.000Z');

    const claims = await service.verify(issued.token);
    expect(claims).toMatchObject({
      userId: 'user-1',
      tenantId: 'tenant-1',
      role: 'DISPATCHER',
      terminalId: 'CAJA-01',
      issuedAt: '2030-01-15T10:00:00.000Z',
      expiresAt: '2030-01-15T10:02:00.000Z',
    });
    expect(claims.tokenId.length).toBeGreaterThan(0);
  });

  it('rejects expired, tampered, wrongly signed and wrongly targeted tokens', async () => {
    let now = new Date('2030-01-15T10:00:00.000Z');
    const service = createAccessTokenService({ ...baseConfig, now: () => now });
    const issued = await service.issue({
      userId: 'user-1',
      tenantId: 'tenant-1',
      role: 'OWNER',
      terminalId: 'CAJA-01',
    });

    const tampered = `${issued.token.slice(0, -2)}xx`;
    await expect(service.verify(tampered)).rejects.toThrow();

    const otherSecret = createAccessTokenService({
      ...baseConfig,
      secret: 'another-secret-0123456789abcdef-0123456789',
      now: () => now,
    });
    await expect(otherSecret.verify(issued.token)).rejects.toThrow();

    const otherAudience = createAccessTokenService({ ...baseConfig, audience: 'other', now: () => now });
    await expect(otherAudience.verify(issued.token)).rejects.toThrow();

    now = new Date('2030-01-15T10:02:01.000Z');
    await expect(service.verify(issued.token)).rejects.toThrow();
  });

  it('validates secret strength and TTL bounds', () => {
    expect(() => createAccessTokenService({ secret: 'short' })).toThrow(/at least 32/);
    expect(() => createAccessTokenService({ ...baseConfig, ttlSeconds: 30 })).toThrow(/TTL/);
    expect(() => createAccessTokenService({ ...baseConfig, ttlSeconds: 50_000 })).toThrow(/TTL/);
  });
});
