import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DomainError } from '@urbanti/shared-domain';
import { createErrorHandler, requestContext, type Logger } from '../src/http/problem-details';

const running: Server[] = [];

afterEach(async () => {
  await Promise.all(
    running.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
});

async function startHarness(logger: Logger): Promise<string> {
  const app = express();
  app.use(requestContext);

  app.get('/domain', () => {
    throw new DomainError('SEAT_NOT_AVAILABLE_FOR_SEGMENT', 'El asiento 4 no esta disponible en el tramo solicitado', {
      internalSeatId: 'should-not-leak',
    });
  });
  app.get('/zod', () => {
    const payload = z.object({
      tenantId: z.string().min(3, 'tenantId es obligatorio'),
      seatNumber: z.number().int('seatNumber debe ser entero'),
    });
    payload.parse({ tenantId: 'x', seatNumber: 1.5 });
  });
  app.get('/uri', () => {
    decodeURIComponent('%E0%A4%A');
  });
  app.get('/boom', () => {
    throw new Error('select * from tickets where qr_token = secret-token; at C:\\urbanti\\urbanti.sqlite');
  });
  app.use(createErrorHandler(logger));

  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.on('error', reject);
  });
  running.push(server);
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

const silentLogger: Logger = { error() {} };

describe('RFC 9457 Problem Details error boundary', () => {
  it('maps DomainError codes to their HTTP status and stable application code', async () => {
    const baseUrl = await startHarness(silentLogger);

    const response = await fetch(`${baseUrl}/domain`, { headers: { 'x-request-id': 'req-123' } });

    expect(response.status).toBe(409);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      type: 'https://urbanti.mx/problems/seat-not-available-for-segment',
      title: 'Conflict',
      status: 409,
      code: 'SEAT_NOT_AVAILABLE_FOR_SEGMENT',
      detail: 'El asiento 4 no esta disponible en el tramo solicitado',
      instance: '/domain',
      requestId: 'req-123',
    });
    expect(JSON.stringify(body)).not.toContain('should-not-leak');
  });

  it('maps Zod validation failures to 400 VALIDATION_ERROR with field errors', async () => {
    const baseUrl = await startHarness(silentLogger);

    const response = await fetch(`${baseUrl}/zod`);

    expect(response.status).toBe(400);
    const body = (await response.json()) as {
      code: string;
      errors: { path: string; message: string }[];
    };
    expect(body.code).toBe('VALIDATION_ERROR');
    expect(body.errors).toEqual(
      expect.arrayContaining([
        { path: 'tenantId', message: 'tenantId es obligatorio' },
        { path: 'seatNumber', message: 'seatNumber debe ser entero' },
      ]),
    );
  });

  it('maps malformed URI parameters to 400 without leaking internals', async () => {
    const baseUrl = await startHarness(silentLogger);

    const response = await fetch(`${baseUrl}/uri`);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });
  });

  it('returns a generic 500 and never leaks stack traces, SQL or file paths', async () => {
    const logged: { message: string; meta?: Record<string, unknown> }[] = [];
    const baseUrl = await startHarness({
      error(message, meta) {
        logged.push({ message, meta });
      },
    });

    const response = await fetch(`${baseUrl}/boom`, { headers: { 'x-request-id': 'req-500' } });

    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
      detail: 'Ocurrio un error interno. Intenta de nuevo mas tarde.',
      requestId: 'req-500',
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('select');
    expect(serialized).not.toContain('secret-token');
    expect(serialized).not.toContain('urbanti.sqlite');
    expect(serialized).not.toContain('stack');
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      message: '[urbanti-api] error interno no controlado',
      meta: { requestId: 'req-500', method: 'GET', name: 'Error' },
    });
  });
});
