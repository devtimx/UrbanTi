import { describe, expect, it } from 'vitest';
import {
  assertTicketBoardable,
  base64UrlToBytes,
  bytesToBase64Url,
  decodeTicketQrPayload,
  encodeTicketQrPayload,
  issueTicketQrToken,
  verifyTicketQrToken,
  type TicketQrPayload,
} from '../src';
import { createNodeQrSigner } from './helpers';

const payload: TicketQrPayload = {
  v: 1,
  tid: 'tenant-1',
  tk: 'ticket-1',
  tr: 'trip-1',
  sn: 7,
  os: 'stop-s0',
  ds: 'stop-s2',
  folio: 'URB-2030-000001',
  iat: '2030-01-15T10:00:00.000Z',
};

describe('ticket QR tokens (URBT1 signed payload)', () => {
  const secret = 'lifetime-test-secret';
  const signer = createNodeQrSigner(secret);

  it('round-trips base64url bytes', () => {
    for (const input of ['', 'a', 'ab', 'abc', 'hello world', 'ñandú']) {
      const bytes = new TextEncoder().encode(input);
      expect(new TextDecoder().decode(base64UrlToBytes(bytesToBase64Url(bytes)))).toBe(input);
    }
    expect(() => base64UrlToBytes('not valid!!')).toThrowError(/invalid characters/);
  });

  it('issues and verifies a signed QR token', async () => {
    const token = await issueTicketQrToken(payload, signer);
    expect(token.startsWith('URBT1.')).toBe(true);
    expect(token.split('.')).toHaveLength(3);
    const verified = await verifyTicketQrToken(token, signer);
    expect(verified).toEqual(payload);
  });

  it('rejects tampered payloads and signatures', async () => {
    const token = await issueTicketQrToken(payload, signer);
    const [prefix, encoded, signature] = token.split('.');
    expect(prefix).toBe('URBT1');
    const tamperedPayload = encodeTicketQrPayload({ ...payload, sn: 99 });
    await expect(verifyTicketQrToken(`${prefix}.${tamperedPayload}.${signature}`, signer)).rejects.toThrowError(
      /signature verification failed/,
    );
    const tamperedSignature = (signature ?? '').slice(0, -2) + 'AA';
    await expect(verifyTicketQrToken(`${prefix}.${encoded}.${tamperedSignature}`, signer)).rejects.toThrow();

    const otherVerifier = createNodeQrSigner('different-secret');
    await expect(verifyTicketQrToken(token, otherVerifier)).rejects.toThrowError(/signature verification failed/);
  });

  it('rejects malformed tokens and payloads', async () => {
    await expect(verifyTicketQrToken('garbage', signer)).rejects.toThrowError(/format is invalid/);
    await expect(verifyTicketQrToken('URBT2.a.b', signer)).rejects.toThrowError(/format is invalid/);
    await expect(verifyTicketQrToken('URBT1..', signer)).rejects.toThrow();
    expect(() => decodeTicketQrPayload('%%%')).toThrow();
    expect(() => decodeTicketQrPayload(bytesToBase64Url(new TextEncoder().encode('{"v":2}')))).toThrow();
    await expect(issueTicketQrToken({ ...payload, sn: 0 }, signer)).rejects.toThrow();
    expect(encodeTicketQrPayload(payload)).not.toContain('=');
  });

  it('validates boarding rules and rejects replay / wrong trip / unpaid tickets', () => {
    const ticket = {
      id: 'ticket-1',
      tenantId: 'tenant-1',
      tripId: 'trip-1',
      status: 'ACTIVE' as const,
      paymentStatus: 'PAID' as const,
      boardedAt: null,
    };
    expect(() => assertTicketBoardable(ticket, { payload, currentTripId: 'trip-1' })).not.toThrow();
    expect(() =>
      assertTicketBoardable(ticket, { payload, currentTripId: 'trip-2' }),
    ).toThrowError(/different trip/);
    expect(() =>
      assertTicketBoardable({ ...ticket, boardedAt: '2030-01-15T11:00:00.000Z' }, { payload, currentTripId: 'trip-1' }),
    ).toThrowError(/already been boarded/);
    expect(() =>
      assertTicketBoardable({ ...ticket, status: 'BOARDED' }, { payload, currentTripId: 'trip-1' }),
    ).toThrowError(/already been boarded/);
    expect(() =>
      assertTicketBoardable({ ...ticket, paymentStatus: 'PENDING' }, { payload, currentTripId: 'trip-1' }),
    ).toThrowError(/not been paid/);
    expect(() =>
      assertTicketBoardable({ ...ticket, status: 'CANCELLED' }, { payload, currentTripId: 'trip-1' }),
    ).toThrowError(/cancelled/);
    expect(() =>
      assertTicketBoardable(ticket, { payload: { ...payload, tk: 'other-ticket' }, currentTripId: 'trip-1' }),
    ).toThrowError(/does not match/);
  });
});
