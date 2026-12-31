import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppDependencies } from '../src/app';

interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

const running: TestServer[] = [];

async function startTestServer(deps: AppDependencies = {}): Promise<TestServer> {
  const app = createApp(deps);
  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.on('error', reject);
  });
  const { port } = server.address() as AddressInfo;
  const harness: TestServer = {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
  running.push(harness);
  return harness;
}

afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.close()));
});

describe('UrbanTi API app (Fase 1)', () => {
  it('exposes a liveness probe with security headers and no framework fingerprint', async () => {
    const fixedNow = new Date('2030-01-15T10:00:00.000Z');
    const { baseUrl } = await startTestServer({ clock: () => fixedNow });

    const response = await fetch(`${baseUrl}/health`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('x-powered-by')).toBeNull();
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    await expect(response.json()).resolves.toEqual({
      status: 'ok',
      service: 'urbanti-api',
      version: '1.0.0',
      timestamp: '2030-01-15T10:00:00.000Z',
    });
  });

  it('propagates a valid client request id and replaces unsafe ones', async () => {
    const { baseUrl } = await startTestServer();

    const accepted = await fetch(`${baseUrl}/health`, { headers: { 'x-request-id': 'caja-01.abc_123' } });
    expect(accepted.headers.get('x-request-id')).toBe('caja-01.abc_123');

    const rejected = await fetch(`${baseUrl}/health`, { headers: { 'x-request-id': 'bad id!!' } });
    const generated = rejected.headers.get('x-request-id');
    expect(generated).not.toBe('bad id!!');
    expect(generated).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('answers unknown routes with an RFC 9457 Problem Details 404', async () => {
    const { baseUrl } = await startTestServer();

    const response = await fetch(`${baseUrl}/api/v1/does-not-exist?token=secret`);

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      type: 'https://urbanti.mx/problems/not-found',
      title: 'Not Found',
      status: 404,
      code: 'NOT_FOUND',
      detail: 'El recurso solicitado no existe',
      instance: '/api/v1/does-not-exist',
    });
    expect(typeof body.requestId).toBe('string');
    expect(JSON.stringify(body)).not.toContain('secret');
    expect(JSON.stringify(body)).not.toContain('token');
    expect(body.stack).toBeUndefined();
  });

  it('maps malformed JSON bodies to a 400 Problem Details response', async () => {
    const { baseUrl } = await startTestServer();

    const response = await fetch(`${baseUrl}/health`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"tenantId": ',
    });

    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    await expect(response.json()).resolves.toMatchObject({
      status: 400,
      code: 'INVALID_JSON',
      title: 'Bad Request',
      instance: '/health',
    });
  });

  it('rejects request bodies above the configured 100kb limit with 413', async () => {
    const { baseUrl } = await startTestServer();

    const response = await fetch(`${baseUrl}/health`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payload: 'x'.repeat(120 * 1024) }),
    });

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      title: 'Content Too Large',
    });
  });

  it('reports readiness 503 when no database is configured', async () => {
    const { baseUrl } = await startTestServer();

    const response = await fetch(`${baseUrl}/ready`);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      instance: '/ready',
    });
  });

  it('reports readiness 200 when the database ping succeeds', async () => {
    let pings = 0;
    const { baseUrl } = await startTestServer({
      database: {
        async ping() {
          pings += 1;
        },
      },
    });

    const response = await fetch(`${baseUrl}/ready`);

    expect(response.status).toBe(200);
    expect(pings).toBe(1);
    await expect(response.json()).resolves.toEqual({ status: 'ready', checks: { database: 'ok' } });
  });

  it('sanitizes database failures on readiness checks and logs internally', async () => {
    const logged: { message: string; meta?: Record<string, unknown> }[] = [];
    const { baseUrl } = await startTestServer({
      database: {
        async ping() {
          throw new Error('password authentication failed for user postgres at 10.0.0.5');
        },
      },
      logger: {
        error(message, meta) {
          logged.push({ message, meta });
        },
      },
    });

    const response = await fetch(`${baseUrl}/ready`);

    expect(response.status).toBe(503);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      detail: 'La base de datos no esta disponible',
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('password');
    expect(serialized).not.toContain('10.0.0.5');
    expect(logged).toHaveLength(1);
    expect(logged[0]?.meta).toEqual({ name: 'Error' });
  });
});
