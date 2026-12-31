import { z } from 'zod';
import { DomainError } from './errors';
import type { Ticket } from './types';

export const QR_TOKEN_PREFIX = 'URBT1';

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function bytesToBase64Url(bytes: Uint8Array): string {
  let output = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    output += BASE64URL_ALPHABET[b0 >> 2];
    output += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    if (b1 === undefined) break;
    output += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    if (b2 === undefined) break;
    output += BASE64URL_ALPHABET[b2 & 0x3f];
  }
  return output;
}

export function base64UrlToBytes(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(input)) {
    throw new DomainError('INVALID_QR_TOKEN', 'QR token contains invalid characters');
  }
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of input) {
    const value = BASE64URL_ALPHABET.indexOf(char);
    if (value === -1) throw new DomainError('INVALID_QR_TOKEN', 'QR token contains invalid characters');
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

export const ticketQrPayloadSchema = z.object({
  v: z.literal(1),
  tid: z.string().min(1),
  tk: z.string().min(1),
  tr: z.string().min(1),
  sn: z.number().int().min(1),
  os: z.string().min(1),
  ds: z.string().min(1),
  folio: z.string().min(1),
  iat: z.string().min(1),
});

export type TicketQrPayload = z.infer<typeof ticketQrPayloadSchema>;

export interface QrTokenSigner {
  /** Returns the base64url HMAC-SHA256 signature of the signing input. */
  sign(data: string): Promise<string>;
}

export interface QrTokenVerifier {
  verify(data: string, signature: string): Promise<boolean>;
}

function encodePayloadSegment(payload: TicketQrPayload): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  return bytesToBase64Url(bytes);
}

export function buildQrSigningInput(payloadSegment: string): string {
  return `${QR_TOKEN_PREFIX}.${payloadSegment}`;
}

export function encodeTicketQrPayload(payload: TicketQrPayload): string {
  return encodePayloadSegment(payload);
}

export function decodeTicketQrPayload(payloadSegment: string): TicketQrPayload {
  try {
    const bytes = base64UrlToBytes(payloadSegment);
    const json = new TextDecoder().decode(bytes);
    return ticketQrPayloadSchema.parse(JSON.parse(json));
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError('INVALID_QR_TOKEN', 'QR token payload is malformed');
  }
}

/** Creates a signed ticket QR token: URBT1.<payload>.<signature>. */
export async function issueTicketQrToken(payload: TicketQrPayload, signer: QrTokenSigner): Promise<string> {
  const parsed = ticketQrPayloadSchema.parse(payload);
  const payloadSegment = encodePayloadSegment(parsed);
  const signature = await signer.sign(buildQrSigningInput(payloadSegment));
  if (!/^[A-Za-z0-9_-]+$/.test(signature)) {
    throw new DomainError('INVALID_QR_TOKEN', 'QR signer returned an invalid signature format');
  }
  return `${QR_TOKEN_PREFIX}.${payloadSegment}.${signature}`;
}

export async function verifyTicketQrToken(token: string, verifier: QrTokenVerifier): Promise<TicketQrPayload> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== QR_TOKEN_PREFIX) {
    throw new DomainError('INVALID_QR_TOKEN', 'QR token format is invalid');
  }
  const [, payloadSegment, signature] = parts;
  if (!payloadSegment || !signature) {
    throw new DomainError('INVALID_QR_TOKEN', 'QR token is incomplete');
  }
  const valid = await verifier.verify(buildQrSigningInput(payloadSegment), signature);
  if (!valid) {
    throw new DomainError('INVALID_QR_TOKEN', 'QR token signature verification failed');
  }
  return decodeTicketQrPayload(payloadSegment);
}

export interface BoardingTicketLike {
  id: string;
  tenantId: string;
  tripId: string;
  status: Ticket['status'];
  paymentStatus: Ticket['paymentStatus'];
  boardedAt: string | null;
}

/**
 * Validates a scanned QR against a ticket before marking boarded_at.
 * Rejects wrong trip, unpaid/cancelled tickets and replays of boarded tickets.
 */
export function assertTicketBoardable(
  ticket: BoardingTicketLike,
  scanned: { payload: TicketQrPayload; currentTripId: string },
): void {
  if (scanned.payload.tk !== ticket.id || scanned.payload.tid !== ticket.tenantId) {
    throw new DomainError('INVALID_QR_TOKEN', 'QR token does not match the ticket being validated');
  }
  if (ticket.paymentStatus !== 'PAID') {
    throw new DomainError('TICKET_NOT_PAID', 'Ticket has not been paid');
  }
  if (ticket.status === 'CANCELLED' || ticket.status === 'REQUIRES_REASSIGNMENT') {
    throw new DomainError('TICKET_CANCELLED', 'Ticket is cancelled or requires reassignment');
  }
  if (ticket.boardedAt !== null || ticket.status === 'BOARDED') {
    throw new DomainError('TICKET_ALREADY_BOARDED', 'Ticket has already been boarded');
  }
  if (ticket.tripId !== scanned.currentTripId || scanned.payload.tr !== scanned.currentTripId) {
    throw new DomainError('TICKET_WRONG_TRIP', 'Ticket belongs to a different trip');
  }
}
