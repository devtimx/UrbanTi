import { describe, expect, it, vi } from 'vitest';
import type { SyncedPosTicket } from '@urbanti/shared-domain';
import { SEED_STOP_IDS, SEED_TRIP_FIXED_TOMORROW_ID } from '@/db/seed';
import {
  ApiNetworkError,
  ApiProblemError,
  SyncApiClient,
  resolveApiBaseUrl,
  type FetchLike,
} from '@/sync/api-client';
import { TEST_SELL_BASE, createTestApp, openDefaultShift } from './helpers';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function loginResponse() {
  return {
    accessToken: 'access-token-1',
    tokenType: 'Bearer',
    expiresInSeconds: 900,
    accessTokenExpiresAt: '2030-01-15T10:15:00.000Z',
    refreshToken: 'refresh-token-1',
    refreshExpiresInSeconds: 2_592_000,
    refreshTokenExpiresAt: '2030-02-14T10:00:00.000Z',
    lease: {
      tenantId: '01900000-0000-7000-8000-000000000001',
      userId: '01900000-0000-7000-8000-000000000102',
      role: 'DISPATCHER',
      terminalId: 'CAJA-01',
      issuedAt: '2030-01-15T10:00:00.000Z',
      expiresAt: '2030-01-15T22:00:00.000Z',
    },
    user: {
      id: '01900000-0000-7000-8000-000000000102',
      tenantId: '01900000-0000-7000-8000-000000000001',
      fullName: 'Ana Torres',
      role: 'DISPATCHER',
      isActive: true,
    },
  };
}

async function issueSyncedTicket(): Promise<SyncedPosTicket> {
  const app = await createTestApp();
  await openDefaultShift(app);
  const sale = await app.sellTicket.execute({
    ...TEST_SELL_BASE,
    tripId: SEED_TRIP_FIXED_TOMORROW_ID,
    seatNumbers: [1],
    originStopId: SEED_STOP_IDS.s0,
    destinationStopId: SEED_STOP_IDS.s3,
    passengerType: 'ADULT',
    cashReceivedCents: 6000,
    idempotencyKey: app.newKey(),
  });
  return { ...sale.tickets[0]!, saleChannel: 'POS_OFFLINE' };
}

describe('SyncApiClient', () => {
  it('resolves sync endpoint precedence and rejects unsafe URLs', () => {
    expect(resolveApiBaseUrl('https://ddns.example.com/urbanti/', 'http://env.local:3000')).toBe(
      'https://ddns.example.com/urbanti',
    );
    expect(resolveApiBaseUrl(null, 'http://env.local:3000/')).toBe('http://env.local:3000');
    expect(resolveApiBaseUrl('   ', undefined)).toBe('http://127.0.0.1:3000');

    for (const unsafe of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://example.com', 'not a url']) {
      expect(() => resolveApiBaseUrl(unsafe, undefined)).toThrow();
    }
  });

  it('performs login, refresh and logout with the expected JSON contract', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/api/auth/logout')) return new Response(null, { status: 204 });
      if (url.endsWith('/api/auth/refresh')) {
        return jsonResponse({
          ...loginResponse(),
          accessToken: 'access-token-2',
          refreshToken: 'refresh-token-2',
        });
      }
      return jsonResponse(loginResponse());
    };
    const client = new SyncApiClient({ baseUrl: 'https://sync.example.com/', fetchImpl });

    const login = await client.login({
      tenantId: 'tenant-1',
      userId: 'user-1',
      pin: '135790',
      terminalId: 'CAJA-01',
    });
    expect(login.accessToken).toBe('access-token-1');
    expect(login.user.fullName).toBe('Ana Torres');
    expect(calls[0]!.url).toBe('https://sync.example.com/api/auth/login');
    expect(calls[0]!.init?.method).toBe('POST');
    expect((calls[0]!.init?.headers as Record<string, string>).authorization).toBeUndefined();
    expect(JSON.parse(String(calls[0]!.init?.body))).toMatchObject({
      tenantId: 'tenant-1',
      userId: 'user-1',
      terminalId: 'CAJA-01',
    });

    const rotated = await client.refresh('refresh-token-1');
    expect(rotated.refreshToken).toBe('refresh-token-2');
    expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({ refreshToken: 'refresh-token-1' });

    await expect(client.logout('refresh-token-2')).resolves.toBeUndefined();
    expect(calls[2]!.url).toBe('https://sync.example.com/api/auth/logout');
    expect(calls[2]!.init?.method).toBe('POST');
  });

  it('maps network failures, RFC 9457 problems and malformed responses to typed errors', async () => {
    const networkClient = new SyncApiClient({
      baseUrl: 'https://sync.example.com',
      fetchImpl: async () => {
        throw new TypeError('offline');
      },
    });
    await expect(
      networkClient.login({ tenantId: 't', userId: 'u', pin: '1234', terminalId: 'CAJA-01' }),
    ).rejects.toBeInstanceOf(ApiNetworkError);

    const problemClient = new SyncApiClient({
      baseUrl: 'https://sync.example.com',
      fetchImpl: async () =>
        jsonResponse(
          {
            type: 'https://urbanti.mx/problems/physical-ticket-conflict',
            title: 'Conflicto de asiento',
            status: 409,
            detail: 'El asiento ya fue vendido en taquilla',
            code: 'PHYSICAL_TICKET_CONFLICT',
            requestId: 'req-123',
          },
          409,
        ),
    });
    const problem = await problemClient.uploadTickets('token', []).catch((error: unknown) => error);
    expect(problem).toBeInstanceOf(ApiProblemError);
    expect(problem).toMatchObject({
      status: 409,
      code: 'PHYSICAL_TICKET_CONFLICT',
      requestId: 'req-123',
      detail: 'El asiento ya fue vendido en taquilla',
    });

    const nonJsonClient = new SyncApiClient({
      baseUrl: 'https://sync.example.com',
      fetchImpl: async () => new Response('<html>bad gateway</html>', { status: 502 }),
    });
    await expect(nonJsonClient.listChanges('token')).rejects.toMatchObject({
      status: 502,
      code: 'HTTP_502',
    });

    const invalidJsonClient = new SyncApiClient({
      baseUrl: 'https://sync.example.com',
      fetchImpl: async () => new Response('{not json', { status: 200 }),
    });
    await expect(invalidJsonClient.listChanges('token')).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });

    const schemaClient = new SyncApiClient({
      baseUrl: 'https://sync.example.com',
      fetchImpl: async () => jsonResponse({ accessToken: 'only-token' }),
    });
    await expect(
      schemaClient.login({ tenantId: 't', userId: 'u', pin: '1234', terminalId: 'CAJA-01' }),
    ).rejects.toThrow();
  });

  it('uploads POS tickets, patches/deletes mutations and pulls changes with bearer auth', async () => {
    const ticket = await issueSyncedTicket();
    const updatedAt = '2030-01-15T10:00:05.000Z';
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      const method = init?.method;
      if (method === 'PUT') {
        return jsonResponse({
          results: [
            {
              index: 0,
              ticketId: ticket.id,
              folio: ticket.folio,
              replayed: false,
              status: 'ACTIVE',
              seatNumber: ticket.seatNumber,
              updatedAt,
              resolutions: [],
            },
          ],
          summary: { received: 1, applied: 1, replayed: 0 },
        });
      }
      if (method === 'PATCH' || method === 'DELETE') {
        const cancelled = method === 'DELETE';
        return jsonResponse({
          results: [
            {
              index: 0,
              ticketId: ticket.id,
              folio: ticket.folio,
              replayed: false,
              status: cancelled ? 'CANCELLED' : 'BOARDED',
              seatNumber: ticket.seatNumber,
              boardedAt: cancelled ? null : updatedAt,
              deletedAt: cancelled ? updatedAt : null,
              updatedAt,
            },
          ],
          summary: { received: 1, applied: 1, replayed: 0 },
        });
      }
      return jsonResponse({
        tickets: [{ ...ticket, status: 'BOARDED', boardedAt: updatedAt, updatedAt }],
        nextCursor: { updatedAt, id: ticket.id },
        hasMore: false,
      });
    };
    const client = new SyncApiClient({ baseUrl: 'https://sync.example.com/tenant', fetchImpl });

    const upload = await client.uploadTickets('token-1', [ticket]);
    expect(upload.summary).toEqual({ received: 1, applied: 1, replayed: 0 });
    expect(calls[0]!.url).toBe('https://sync.example.com/tenant/api/sync/tickets');
    expect(calls[0]!.init?.method).toBe('PUT');
    expect((calls[0]!.init?.headers as Record<string, string>).authorization).toBe('Bearer token-1');
    const uploadBody = JSON.parse(String(calls[0]!.init?.body));
    expect(uploadBody.tickets).toHaveLength(1);
    expect(uploadBody.tickets[0]).toMatchObject({
      id: ticket.id,
      saleChannel: 'POS_OFFLINE',
      branchId: ticket.branchId,
      conflictFlag: false,
    });

    const boarded = await client.patchTickets('token-2', [
      { ticketId: ticket.id, baseUpdatedAt: updatedAt, boardedAt: updatedAt },
    ]);
    expect(boarded.results[0]).toMatchObject({ status: 'BOARDED', boardedAt: updatedAt });
    expect(calls[1]!.init?.method).toBe('PATCH');
    expect((calls[1]!.init?.headers as Record<string, string>).authorization).toBe('Bearer token-2');
    expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({
      mutations: [{ ticketId: ticket.id, baseUpdatedAt: updatedAt, boardedAt: updatedAt }],
    });

    const deleted = await client.deleteTickets('token-3', [
      { ticketId: ticket.id, baseUpdatedAt: updatedAt },
    ]);
    expect(deleted.results[0]).toMatchObject({ status: 'CANCELLED', deletedAt: updatedAt });
    expect(calls[2]!.init?.method).toBe('DELETE');
    expect(JSON.parse(String(calls[2]!.init?.body))).toEqual({
      mutations: [{ ticketId: ticket.id, baseUpdatedAt: updatedAt }],
    });

    const changes = await client.listChanges('token-4', {
      since: '2030-01-15T09:00:00.000Z',
      sinceId: ticket.id,
      limit: 100,
    });
    expect(changes.tickets).toHaveLength(1);
    expect(changes.nextCursor).toEqual({ updatedAt, id: ticket.id });
    expect(calls[3]!.url).toBe(
      `https://sync.example.com/tenant/api/sync/changes?since=2030-01-15T09%3A00%3A00.000Z&sinceId=${ticket.id}&limit=100`,
    );
    expect(calls[3]!.init?.method).toBe('GET');
    expect((calls[3]!.init?.headers as Record<string, string>).authorization).toBe('Bearer token-4');

    expect(() => client.setBaseUrl('file:///tmp/db')).toThrow();
    expect(client.getBaseUrl()).toBe('https://sync.example.com/tenant');
  });

  it('sends the optional branch API key only on /api/sync requests', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/api/sync/tickets')) {
        return jsonResponse({ results: [], summary: { received: 0, applied: 0, replayed: 0 } });
      }
      return jsonResponse(loginResponse());
    };
    const client = new SyncApiClient({
      baseUrl: 'https://sync.example.com',
      fetchImpl,
      branchApiKey: 'branch-key-suc-01-0123456789abcdef',
    });

    await client.login({
      tenantId: 'tenant-1',
      userId: 'user-1',
      pin: '135790',
      terminalId: 'SUC-01',
    });
    expect((calls[0]!.init?.headers as Record<string, string>)['x-branch-api-key']).toBeUndefined();

    await client.uploadTickets('token-1', []);
    expect((calls[1]!.init?.headers as Record<string, string>)['x-branch-api-key']).toBe(
      'branch-key-suc-01-0123456789abcdef',
    );

    client.setBranchApiKey(null);
    await client.uploadTickets('token-2', []).catch(() => undefined);
    expect((calls[2]!.init?.headers as Record<string, string>)['x-branch-api-key']).toBeUndefined();
  });
});
