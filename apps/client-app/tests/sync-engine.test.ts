import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  type DeleteSyncedTicketMutation,
  type PatchSyncedTicketMutation,
  type SyncedPosTicket,
  type Ticket,
} from '@urbanti/shared-domain';
import { branches, tenants } from '@/db/schema/sqlite';
import { SEED_BRANCH_IDS, SEED_DISPATCHER_ID, SEED_STOP_IDS, SEED_TENANT_ID, SEED_TRIP_FIXED_TOMORROW_ID } from '@/db/seed';
import {
  ApiNetworkError,
  ApiProblemError,
  type ChangesQuery,
  type CloudLoginResponse,
  type CloudRefreshResponse,
  type SyncApiClient,
  type SyncChangesResponse,
  type SyncMutationsResponse,
  type SyncUploadResponse,
} from '@/sync/api-client';
import {
  CloudSessionManager,
  type CloudAuthApi,
  type CloudSessionStorage,
} from '@/sync/cloud-session';
import { SyncEngine } from '@/sync/sync-engine';
import { createMemorySyncStorage } from '@/sync/sync-state';
import { TEST_SELL_BASE, createTestApp, openDefaultShift, type TestApp } from './helpers';

function memoryCloudStorage(): CloudSessionStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

function fakeCloudAuth(app: TestApp): CloudAuthApi & {
  login: ReturnType<typeof vi.fn<CloudAuthApi['login']>>;
  refresh: ReturnType<typeof vi.fn<CloudAuthApi['refresh']>>;
  logout: ReturnType<typeof vi.fn<CloudAuthApi['logout']>>;
} {
  const nowMs = app.clock.now().getTime();
  const accessExpires = new Date(nowMs + 15 * 60 * 1000).toISOString();
  const refreshExpires = new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString();
  const user = {
    id: SEED_DISPATCHER_ID,
    tenantId: SEED_TENANT_ID,
    fullName: 'Ana Torres',
    role: 'DISPATCHER' as const,
    isActive: true,
  };
  const login = vi.fn<CloudAuthApi['login']>(
    async (): Promise<CloudLoginResponse> => ({
      accessToken: 'access-token-1',
      tokenType: 'Bearer',
      expiresInSeconds: 900,
      accessTokenExpiresAt: accessExpires,
      refreshToken: 'refresh-token-1',
      refreshExpiresInSeconds: 2_592_000,
      refreshTokenExpiresAt: refreshExpires,
      lease: {
        tenantId: SEED_TENANT_ID,
        userId: SEED_DISPATCHER_ID,
        role: 'DISPATCHER',
        terminalId: 'CAJA-01',
        issuedAt: app.clock.now().toISOString(),
        expiresAt: new Date(nowMs + 12 * 60 * 60 * 1000).toISOString(),
      },
      user,
    }),
  );
  const refresh = vi.fn<CloudAuthApi['refresh']>(
    async (): Promise<CloudRefreshResponse> => ({
      accessToken: 'access-token-2',
      tokenType: 'Bearer',
      expiresInSeconds: 900,
      accessTokenExpiresAt: accessExpires,
      refreshToken: 'refresh-token-2',
      refreshExpiresInSeconds: 2_592_000,
      refreshTokenExpiresAt: refreshExpires,
      user,
    }),
  );
  const logout = vi.fn<CloudAuthApi['logout']>(async () => undefined);
  return { login, refresh, logout };
}

class FakeSyncApi {
  baseUrl = 'https://initial.example.com';
  readonly setBaseUrlCalls: string[] = [];
  readonly uploadCalls: SyncedPosTicket[][] = [];
  readonly patchCalls: PatchSyncedTicketMutation[][] = [];
  readonly deleteCalls: DeleteSyncedTicketMutation[][] = [];
  readonly changesCalls: ChangesQuery[] = [];
  readonly tokens: Array<string | undefined> = [];

  onUpload?: (tickets: readonly SyncedPosTicket[], call: number) => Promise<SyncUploadResponse> | SyncUploadResponse;
  onPatch?: (
    mutations: readonly PatchSyncedTicketMutation[],
  ) => Promise<SyncMutationsResponse> | SyncMutationsResponse;
  onDelete?: (
    mutations: readonly DeleteSyncedTicketMutation[],
  ) => Promise<SyncMutationsResponse> | SyncMutationsResponse;
  onChanges?: (query: ChangesQuery, call: number) => Promise<SyncChangesResponse> | SyncChangesResponse;

  private updatedAt = '2030-01-15T10:00:05.000Z';

  setBaseUrl(url: string): void {
    this.baseUrl = url;
    this.setBaseUrlCalls.push(url);
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  setServerUpdatedAt(value: string): void {
    this.updatedAt = value;
  }

  async uploadTickets(token: string, tickets: readonly SyncedPosTicket[]): Promise<SyncUploadResponse> {
    this.uploadCalls.push([...tickets]);
    this.tokens.push(token);
    if (this.onUpload) return this.onUpload(tickets, this.uploadCalls.length);
    return {
      results: tickets.map((ticket, index) => ({
        index,
        ticketId: ticket.id,
        folio: ticket.folio,
        replayed: false,
        status: ticket.status,
        seatNumber: ticket.seatNumber,
        updatedAt: this.updatedAt,
        resolutions: [],
      })),
      summary: { received: tickets.length, applied: tickets.length, replayed: 0 },
    };
  }

  async patchTickets(
    token: string,
    mutations: readonly PatchSyncedTicketMutation[],
  ): Promise<SyncMutationsResponse> {
    this.patchCalls.push([...mutations]);
    this.tokens.push(token);
    if (this.onPatch) return this.onPatch(mutations);
    return {
      results: mutations.map((mutation, index) => ({
        index,
        ticketId: mutation.ticketId,
        folio: 'URB-SYNC',
        replayed: false,
        status: 'BOARDED' as const,
        seatNumber: 1,
        boardedAt: mutation.boardedAt,
        deletedAt: null,
        updatedAt: this.updatedAt,
      })),
      summary: { received: mutations.length, applied: mutations.length, replayed: 0 },
    };
  }

  async deleteTickets(
    token: string,
    mutations: readonly DeleteSyncedTicketMutation[],
  ): Promise<SyncMutationsResponse> {
    this.deleteCalls.push([...mutations]);
    this.tokens.push(token);
    if (this.onDelete) return this.onDelete(mutations);
    return {
      results: mutations.map((mutation, index) => ({
        index,
        ticketId: mutation.ticketId,
        folio: 'URB-SYNC',
        replayed: false,
        status: 'CANCELLED' as const,
        seatNumber: 1,
        boardedAt: null,
        deletedAt: this.updatedAt,
        updatedAt: this.updatedAt,
      })),
      summary: { received: mutations.length, applied: mutations.length, replayed: 0 },
    };
  }

  async listChanges(token: string, query: ChangesQuery = {}): Promise<SyncChangesResponse> {
    this.changesCalls.push({ ...query });
    this.tokens.push(token);
    if (this.onChanges) return this.onChanges(query, this.changesCalls.length);
    return { tickets: [], nextCursor: null, hasMore: false };
  }
}

async function setup(options: { authenticated?: boolean; terminalId?: string } = {}) {
  const app = await createTestApp();
  const terminalId = options.terminalId ?? 'CAJA-01';
  await openDefaultShift(app, 50_000, SEED_DISPATCHER_ID, terminalId);
  const auth = fakeCloudAuth(app);
  const cloudStorage = memoryCloudStorage();
  const session = new CloudSessionManager({
    api: auth,
    storage: cloudStorage,
    now: () => app.clock.now().getTime(),
  });
  if (options.authenticated !== false) {
    await session.login({
      tenantId: SEED_TENANT_ID,
      userId: SEED_DISPATCHER_ID,
      pin: '135790',
      terminalId,
    });
  }
  const api = new FakeSyncApi();
  const syncStorage = createMemorySyncStorage();
  const engine = new SyncEngine({
    db: app.db,
    clock: app.clock,
    tenantId: SEED_TENANT_ID,
    terminalId,
    api: api as unknown as SyncApiClient,
    session,
    storage: syncStorage,
    pollIntervalMs: 600_000,
  });
  return { app, auth, cloudStorage, session, api, syncStorage, engine, terminalId };
}

async function openShift(app: TestApp, terminalId = 'CAJA-01') {
  return openDefaultShift(app, 50_000, SEED_DISPATCHER_ID, terminalId);
}

async function sellTicket(app: TestApp, seatNumber: number, terminalId = 'CAJA-01'): Promise<Ticket> {
  if (terminalId !== 'CAJA-01') await openShift(app, terminalId);
  const sale = await app.sellTicket.execute({
    ...TEST_SELL_BASE,
    terminalId,
    tripId: SEED_TRIP_FIXED_TOMORROW_ID,
    seatNumbers: [seatNumber],
    originStopId: SEED_STOP_IDS.s0,
    destinationStopId: SEED_STOP_IDS.s3,
    passengerType: 'ADULT',
    cashReceivedCents: 6000,
    idempotencyKey: app.newKey(),
  });
  return sale.tickets[0]!;
}

function remoteTicket(overrides: Partial<Ticket> = {}): Ticket {
  const now = '2030-01-15T09:55:00.000Z';
  return {
    id: '01900000-0000-7000-8000-000000009001',
    tenantId: SEED_TENANT_ID,
    tripId: SEED_TRIP_FIXED_TOMORROW_ID,
    branchId: SEED_BRANCH_IDS.s0,
    saleGroupId: '01900000-0000-7000-8000-000000009101',
    saleIdempotencyKey: 'web-sale-0001',
    cashShiftId: null,
    folio: 'URB-WEB-2030-000001',
    seatNumber: 7,
    originStopId: SEED_STOP_IDS.s0,
    destinationStopId: SEED_STOP_IDS.s3,
    passengerName: 'Pasajero Web',
    passengerPhone: null,
    passengerType: 'ADULT',
    priceCents: 6000,
    taxRateBps: 1600,
    taxCents: 828,
    paymentMethod: 'MERCADOPAGO',
    paymentStatus: 'PAID',
    saleChannel: 'WEB_PWA',
    status: 'ACTIVE',
    conflictFlag: false,
    qrToken: 'URBT1.remote-token.signature',
    boardedAt: null,
    terminalId: null,
    createdByUserId: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    ...overrides,
  };
}

async function readTicket(app: TestApp, id: string): Promise<Ticket | null> {
  return app.uow.read((repos) => repos.tickets.findByIdIncludingDeleted(SEED_TENANT_ID, id));
}

function problem(status: number, code: string): ApiProblemError {
  return new ApiProblemError(status, { code, status, detail: `Error ${code}` });
}

describe('SyncEngine', () => {
  it('uploads POS_OFFLINE tickets once, applies receipts and surfaces conflict resolutions', async () => {
    const { app, api, engine } = await setup();
    const ticket = await sellTicket(app, 1);
    api.onUpload = (tickets) => ({
      results: [
        {
          index: 0,
          ticketId: tickets[0]!.id,
          folio: tickets[0]!.folio,
          replayed: false,
          status: 'ACTIVE',
          seatNumber: 1,
          updatedAt: app.clock.now().toISOString(),
          resolutions: [
            {
              ticketId: remoteTicket().id,
              resolution: 'REASSIGNED',
              previousSeatNumber: 1,
              newSeatNumber: 3,
              creditCents: 0,
            },
          ],
        },
      ],
      summary: { received: 1, applied: 1, replayed: 0 },
    });

    const first = await engine.syncNow();
    expect(first).toMatchObject({ outcome: 'ONLINE', uploaded: 1, mutations: 0, downloaded: 0 });
    expect(api.uploadCalls).toHaveLength(1);
    expect(api.uploadCalls[0]![0]!.id).toBe(ticket.id);
    expect(api.tokens).toContain('access-token-1');

    const stored = await readTicket(app, ticket.id);
    expect(stored?.updatedAt).toBe(app.clock.now().toISOString());
    const snapshot = engine.getSnapshot();
    expect(snapshot).toMatchObject({
      phase: 'ONLINE',
      pendingUploads: 0,
      blockedUploads: 0,
      conflictNotices: 1,
    });
    expect(snapshot.recentConflictNotices[0]).toMatchObject({
      kind: 'REASSIGNED',
      ticketId: remoteTicket().id,
      relatedTicketId: ticket.id,
      message: expect.stringContaining('reasignado'),
    });

    const second = await engine.syncNow();
    expect(second).toMatchObject({ outcome: 'ONLINE', uploaded: 0 });
    expect(api.uploadCalls).toHaveLength(1);
  });

  it('isolates a deterministic upload conflict, keeps the rest flowing and retries blocked tickets', async () => {
    const { app, api, engine } = await setup();
    const blockedTicket = await sellTicket(app, 1);
    const goodTicket = await sellTicket(app, 2);
    const serverTime = new Date(app.clock.now().getTime() + 5000).toISOString();
    api.onUpload = (tickets) => {
      if (tickets.length > 1) throw problem(409, 'SYNC_VERSION_CONFLICT');
      if (tickets[0]!.id === blockedTicket.id) throw problem(409, 'SYNC_VERSION_CONFLICT');
      return {
        results: [
          {
            index: 0,
            ticketId: tickets[0]!.id,
            folio: tickets[0]!.folio,
            replayed: false,
            status: 'ACTIVE',
            seatNumber: 2,
            updatedAt: serverTime,
            resolutions: [],
          },
        ],
        summary: { received: 1, applied: 1, replayed: 0 },
      };
    };

    const result = await engine.syncNow();
    expect(result).toMatchObject({ outcome: 'ONLINE', uploaded: 1 });
    expect(api.uploadCalls).toHaveLength(3);
    expect(engine.getSnapshot()).toMatchObject({
      blockedUploads: 1,
      pendingUploads: 0,
      conflictNotices: 1,
    });
    expect(engine.getSnapshot().recentConflictNotices[0]).toMatchObject({
      kind: 'UPLOAD_BLOCKED',
      ticketId: blockedTicket.id,
    });
    expect((await readTicket(app, goodTicket.id))?.updatedAt).toBe(serverTime);
    expect((await readTicket(app, blockedTicket.id))?.updatedAt).not.toBe(serverTime);

    api.onUpload = (tickets) => ({
      results: [
        {
          index: 0,
          ticketId: tickets[0]!.id,
          folio: tickets[0]!.folio,
          replayed: false,
          status: 'ACTIVE',
          seatNumber: blockedTicket.seatNumber,
          updatedAt: serverTime,
          resolutions: [],
        },
      ],
      summary: { received: 1, applied: 1, replayed: 0 },
    });
    const retried = await engine.retryBlocked();
    expect(retried).toMatchObject({ outcome: 'ONLINE', uploaded: 1 });
    expect(engine.getSnapshot()).toMatchObject({ blockedUploads: 0, pendingUploads: 0 });
    expect((await readTicket(app, blockedTicket.id))?.updatedAt).toBe(serverTime);
  });

  it('queues BOARDED/CANCELLED only after a receipt and applies mutations with optimistic base timestamps', async () => {
    const { app, api, engine } = await setup();
    const first = await sellTicket(app, 1);
    const second = await sellTicket(app, 2);
    const serverTime = new Date(app.clock.now().getTime() + 5000).toISOString();
    api.setServerUpdatedAt(serverTime);
    await engine.syncNow();
    expect(api.uploadCalls).toHaveLength(1);

    const boardedAt = app.clock.now().toISOString();
    await engine.queueBoarded(first.id, boardedAt);
    await engine.queueBoarded(first.id, boardedAt); // idempotent
    expect(engine.getSnapshot().pendingMutations).toBe(1);
    expect(await readTicket(app, first.id)).toMatchObject({ status: 'BOARDED', boardedAt });

    const afterBoard = await engine.syncNow();
    expect(afterBoard).toMatchObject({ outcome: 'ONLINE', mutations: 1 });
    expect(api.patchCalls).toHaveLength(1);
    expect(api.patchCalls[0]![0]).toEqual({
      ticketId: first.id,
      baseUpdatedAt: serverTime,
      boardedAt,
    });
    expect(engine.getSnapshot().pendingMutations).toBe(0);
    expect(await readTicket(app, first.id)).toMatchObject({
      status: 'BOARDED',
      boardedAt,
      updatedAt: serverTime,
    });

    await engine.queueCancelled(second.id);
    expect(engine.getSnapshot().pendingMutations).toBe(1);
    const localCancelled = await readTicket(app, second.id);
    expect(localCancelled?.status).toBe('CANCELLED');
    expect(localCancelled?.deletedAt).not.toBeNull();

    const afterCancel = await engine.syncNow();
    expect(afterCancel).toMatchObject({ outcome: 'ONLINE', mutations: 1 });
    expect(api.deleteCalls).toHaveLength(1);
    expect(api.deleteCalls[0]![0]).toEqual({ ticketId: second.id, baseUpdatedAt: serverTime });
    expect(engine.getSnapshot().pendingMutations).toBe(0);
    expect(await readTicket(app, second.id)).toMatchObject({
      status: 'CANCELLED',
      deletedAt: serverTime,
    });

    const unsynced = await sellTicket(app, 3);
    await engine.queueBoarded(unsynced.id);
    expect((await readTicket(app, unsynced.id))?.status).toBe('BOARDED');
    expect(engine.getSnapshot().pendingMutations).toBe(0);

    await expect(engine.queueCancelled(first.id)).rejects.toMatchObject({ code: 'TICKET_ALREADY_BOARDED' });
    await expect(engine.queueBoarded(second.id)).rejects.toMatchObject({ code: 'TICKET_CANCELLED' });
    await expect(engine.queueBoarded('missing-ticket')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(engine.queueCancelled(second.id)).resolves.toBeUndefined();
  });

  it('refreshes once on 401 AUTH_TOKEN_INVALID and expires the session on a persistent 401', async () => {
    const retry = await setup();
    await sellTicket(retry.app, 1);
    let uploadAttempts = 0;
    retry.api.onUpload = (tickets) => {
      uploadAttempts += 1;
      if (uploadAttempts === 1) throw problem(401, 'AUTH_TOKEN_INVALID');
      return {
        results: [
          {
            index: 0,
            ticketId: tickets[0]!.id,
            folio: tickets[0]!.folio,
            replayed: false,
            status: 'ACTIVE',
            seatNumber: 1,
            updatedAt: retry.app.clock.now().toISOString(),
            resolutions: [],
          },
        ],
        summary: { received: 1, applied: 1, replayed: 0 },
      };
    };

    const recovered = await retry.engine.syncNow();
    expect(recovered).toMatchObject({ outcome: 'ONLINE', uploaded: 1 });
    expect(retry.auth.refresh).toHaveBeenCalledTimes(1);
    expect(retry.api.tokens).toContain('access-token-2');
    expect(retry.api.uploadCalls).toHaveLength(2);

    const expired = await setup();
    const ticket = await sellTicket(expired.app, 1);
    expired.api.onUpload = () => {
      throw problem(401, 'AUTH_TOKEN_INVALID');
    };
    const failed = await expired.engine.syncNow();
    expect(failed.outcome).toBe('AUTH_REQUIRED');
    expect(expired.auth.refresh).toHaveBeenCalledTimes(1);
    expect(expired.api.uploadCalls).toHaveLength(2);
    expect(expired.session.getInfo()).toMatchObject({ authenticated: false, expired: true });
    expect(expired.engine.getSnapshot()).toMatchObject({
      phase: 'AUTH_REQUIRED',
      sessionExpired: true,
      pendingUploads: 1,
    });
    expect(await readTicket(expired.app, ticket.id)).toMatchObject({ id: ticket.id });

    const afterExpiry = await expired.engine.syncNow();
    expect(afterExpiry.outcome).toBe('AUTH_REQUIRED');
    expect(expired.api.uploadCalls).toHaveLength(2);
  });

  it('keeps the outbox pending while offline and recovers on the next sync', async () => {
    const { app, api, engine } = await setup();
    const ticket = await sellTicket(app, 1);
    api.onUpload = () => {
      throw new ApiNetworkError();
    };

    const offline = await engine.syncNow();
    expect(offline).toMatchObject({ outcome: 'OFFLINE', uploaded: 0 });
    expect(engine.getSnapshot()).toMatchObject({
      phase: 'OFFLINE',
      pendingUploads: 1,
      lastError: expect.stringContaining('conexión'),
    });

    api.onUpload = undefined;
    const online = await engine.syncNow();
    expect(online).toMatchObject({ outcome: 'ONLINE', uploaded: 1 });
    expect(engine.getSnapshot()).toMatchObject({ phase: 'ONLINE', pendingUploads: 0 });
    expect((await readTicket(app, ticket.id))?.updatedAt).toBe('2030-01-15T10:00:05.000Z');
  });

  it('pulls remote tickets by keyset cursor, skips orphan references and preserves unsynced local sales', async () => {
    const { app, api, engine } = await setup();
    const local = await sellTicket(app, 2);
    const remote = remoteTicket();
    const orphan = remoteTicket({
      id: '01900000-0000-7000-8000-000000009002',
      folio: 'URB-WEB-2030-000002',
      seatNumber: 8,
      tripId: 'missing-trip',
    });
    const localCopy = { ...local, status: 'CANCELLED' as const, deletedAt: '2030-01-15T10:00:09.000Z' };
    const page1Cursor = { updatedAt: '2030-01-15T09:56:00.000Z', id: remote.id };
    const page2Cursor = { updatedAt: '2030-01-15T09:57:00.000Z', id: orphan.id };

    api.onUpload = () => {
      throw problem(409, 'SYNC_VERSION_CONFLICT');
    };
    api.onChanges = (_query, call) => {
      if (call === 1) {
        return { tickets: [remote, localCopy], nextCursor: page1Cursor, hasMore: true };
      }
      if (call === 2) {
        return { tickets: [orphan], nextCursor: page2Cursor, hasMore: false };
      }
      return { tickets: [], nextCursor: null, hasMore: false };
    };

    const result = await engine.syncNow();
    expect(result).toMatchObject({ outcome: 'ONLINE', downloaded: 1 });
    expect(api.changesCalls[0]).toEqual({ limit: 100 });
    expect(api.changesCalls[1]).toEqual({
      since: page1Cursor.updatedAt,
      sinceId: page1Cursor.id,
      limit: 100,
    });

    expect(await readTicket(app, remote.id)).toMatchObject({
      id: remote.id,
      seatNumber: 7,
      saleChannel: 'WEB_PWA',
      branchId: SEED_BRANCH_IDS.s0,
    });
    expect(await readTicket(app, orphan.id)).toBeNull();
    expect(await readTicket(app, local.id)).toMatchObject({
      status: 'ACTIVE',
      deletedAt: null,
    });
    expect(engine.getSnapshot().cursor).toEqual(page2Cursor);

    await engine.syncNow();
    expect(api.changesCalls[2]).toEqual({
      since: page2Cursor.updatedAt,
      sinceId: page2Cursor.id,
      limit: 100,
    });
  });

  it('resolves tenant sync endpoints, updates the branch heartbeat and stays local without a session', async () => {
    const { app, api, engine } = await setup({ terminalId: 'SUC-01' });
    api.setBaseUrl = (url: string) => {
      api.baseUrl = url;
      api.setBaseUrlCalls.push(url);
    };

    await engine.syncNow();
    expect(api.baseUrl).toBe('https://initial.example.com');
    expect(api.setBaseUrlCalls).toEqual([]);
    const branch = await app.uow.read((repos) => repos.branches.findByCode(SEED_TENANT_ID, 'SUC-01'));
    expect(branch?.lastSeenAt).toBe(app.clock.now().toISOString());

    await app.db
      .update(tenants)
      .set({ syncEndpointUrl: 'https://nodo-ddns.example.com' })
      .where(eq(tenants.id, SEED_TENANT_ID));
    await engine.syncNow();
    expect(api.baseUrl).toBe('https://nodo-ddns.example.com');
    expect(api.setBaseUrlCalls).toEqual(['https://nodo-ddns.example.com']);

    const offlineSetup = await setup({ authenticated: false });
    const pending = await sellTicket(offlineSetup.app, 4);
    await expect(offlineSetup.engine.notifyLocalChange()).resolves.toBeNull();
    expect(offlineSetup.engine.getSnapshot()).toMatchObject({
      phase: 'LOCAL_ONLY',
      pendingUploads: 1,
    });
    expect(await readTicket(offlineSetup.app, pending.id)).not.toBeNull();
  });

  it('single-flights concurrent syncNow calls so a ticket is uploaded only once', async () => {
    const { app, api, engine } = await setup();
    const ticket = await sellTicket(app, 1);
    api.onUpload = async (tickets) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return {
        results: [
          {
            index: 0,
            ticketId: tickets[0]!.id,
            folio: tickets[0]!.folio,
            replayed: false,
            status: 'ACTIVE',
            seatNumber: 1,
            updatedAt: app.clock.now().toISOString(),
            resolutions: [],
          },
        ],
        summary: { received: 1, applied: 1, replayed: 0 },
      };
    };

    const [a, b] = await Promise.all([engine.syncNow(), engine.syncNow()]);
    expect(a.outcome).toBe('ONLINE');
    expect(b.outcome).toBe('ONLINE');
    expect(api.uploadCalls).toHaveLength(1);
    expect(api.uploadCalls[0]![0]!.id).toBe(ticket.id);
    expect(engine.getSnapshot().pendingUploads).toBe(0);
  });
});
