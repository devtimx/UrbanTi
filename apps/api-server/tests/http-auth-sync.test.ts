import { createHash, createHmac } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuthenticateWithPinUseCase,
  DeleteSyncedTicketUseCase,
  IssueRefreshTokenUseCase,
  ListTicketChangesUseCase,
  PatchSyncedTicketUseCase,
  ReconcileSyncedPosTicketUseCase,
  RevokeRefreshTokenUseCase,
  RotateRefreshTokenUseCase,
  REFRESH_AUTH_ACTIONS,
  createUrvan15Layout,
  verifyTicketQrToken,
  type DomainEvent,
  type Route,
  type RouteStop,
  type Ticket,
  type Trip,
  type User,
  type Vehicle,
} from '@urbanti/shared-domain';
import {
  createInMemoryStore,
  createInMemoryUnitOfWork,
  type InMemoryStore,
} from '@urbanti/shared-domain/testing';
import { createAccessTokenService, type AccessTokenService } from '../src/auth/token-service';
import { createNodePinHasher } from '../src/infra/pin-pbkdf2';
import { createNodeQrTokenSigner } from '../src/infra/qr-token';
import { createNodeRefreshTokenGenerator, createNodeRefreshTokenHasher } from '../src/infra/refresh-token';
import { createUuidV7Generator } from '../src/infra/uuidv7';
import { closeTestServers, startTestServer, type TestServer } from './helpers';

const JWT_SECRET = 'test-jwt-secret-0123456789abcdef-0123456789';
const QR_SECRET = 'test-qr-secret-0123456789abcdef-0123456789';
const BASE_TS = '2030-01-15T10:00:00.000Z';

const TENANT_ID = '01900000-0000-7000-8000-000000009001';
const OTHER_TENANT_ID = '01900000-0000-7000-8000-000000009002';
const OWNER_ID = '01900000-0000-7000-8000-000000009101';
const DISPATCHER_ID = '01900000-0000-7000-8000-000000009102';
const DRIVER_USER_ID = '01900000-0000-7000-8000-000000009104';
const ROUTE_ID = '01900000-0000-7000-8000-000000009201';
const VEHICLE_ID = '01900000-0000-7000-8000-000000009301';
const STOP_S0 = '01900000-0000-7000-8000-000000009401';
const STOP_S1 = '01900000-0000-7000-8000-000000009402';
const STOP_S2 = '01900000-0000-7000-8000-000000009403';
const STOP_S3 = '01900000-0000-7000-8000-000000009404';
const TRIP_ID = '01900000-0000-7000-8000-000000009501';
const ONLINE_TICKET_ID = '01900000-0000-7000-8000-000000009701';

interface LoginBody {
  accessToken: string;
  tokenType: string;
  expiresInSeconds: number;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshExpiresInSeconds: number;
  refreshTokenExpiresAt: string;
  lease: {
    tenantId: string;
    userId: string;
    role: string;
    terminalId: string;
    issuedAt: string;
    expiresAt: string;
  };
  user: {
    id: string;
    tenantId: string;
    fullName: string;
    role: string;
    isActive: boolean;
  };
}

interface RefreshBody {
  accessToken: string;
  tokenType: string;
  expiresInSeconds: number;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshExpiresInSeconds: number;
  refreshTokenExpiresAt: string;
  user: {
    id: string;
    tenantId: string;
    fullName: string;
    role: string;
    isActive: boolean;
  };
}

interface ProblemBody {
  status: number;
  code: string;
  detail: string;
  title: string;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

interface SyncItemResult {
  index: number;
  ticketId: string;
  folio: string;
  replayed: boolean;
  status: string;
  seatNumber: number;
  resolutions: Array<{
    ticketId: string;
    resolution: string;
    previousSeatNumber: number;
    newSeatNumber: number | null;
    creditCents: number;
  }>;
}

interface SyncBody {
  results: SyncItemResult[];
  summary: { received: number; applied: number; replayed: number };
}

interface PosTicketOverrides {
  id?: string;
  tenantId?: string;
  tripId?: string;
  saleGroupId?: string;
  saleIdempotencyKey?: string;
  folio?: string;
  seatNumber?: number;
  originStopId?: string;
  destinationStopId?: string;
  passengerName?: string;
  terminalId?: string | null;
  createdByUserId?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

const pinHasher = createNodePinHasher({ iterations: 100_000 });
let ownerPinHash = '';
let dispatcherPinHash = '';
let driverPinHash = '';

beforeAll(async () => {
  ownerPinHash = await pinHasher.hash('246810');
  dispatcherPinHash = await pinHasher.hash('135790');
  driverPinHash = await pinHasher.hash('112233');
});

afterAll(async () => {
  await closeTestServers();
});

let store: InMemoryStore;
let events: DomainEvent[];
let server: TestServer;
let tokenService: AccessTokenService;
let current: Date;

function makeTicket(overrides: PosTicketOverrides): Ticket {
  return {
    id: overrides.id ?? '01900000-0000-7000-8000-000000009801',
    tenantId: overrides.tenantId ?? TENANT_ID,
    tripId: overrides.tripId ?? TRIP_ID,
    branchId: null,
    saleGroupId: overrides.saleGroupId ?? '01900000-0000-7000-8000-000000009802',
    saleIdempotencyKey: overrides.saleIdempotencyKey ?? 'caja01-sale-0001',
    cashShiftId: null,
    folio: overrides.folio ?? 'CAJA-01-FAC-000001',
    seatNumber: overrides.seatNumber ?? 1,
    originStopId: overrides.originStopId ?? STOP_S0,
    destinationStopId: overrides.destinationStopId ?? STOP_S3,
    passengerName: overrides.passengerName ?? 'Cliente Prueba E2E',
    passengerPhone: '4431234567',
    passengerType: 'ADULT',
    priceCents: 6000,
    taxRateBps: 1600,
    taxCents: 828,
    paymentMethod: 'CASH',
    paymentStatus: 'PAID',
    saleChannel: 'POS_OFFLINE',
    status: 'ACTIVE',
    conflictFlag: false,
    qrToken: 'URBT1.pos-ticket.seed-signature',
    boardedAt: null,
    terminalId: overrides.terminalId === undefined ? 'CAJA-01' : overrides.terminalId,
    createdByUserId: overrides.createdByUserId === undefined ? DISPATCHER_ID : overrides.createdByUserId,
    createdAt: overrides.createdAt ?? BASE_TS,
    updatedAt: overrides.updatedAt ?? BASE_TS,
    deletedAt: null,
  };
}

function makeOnlineTicket(): Ticket {
  return {
    id: ONLINE_TICKET_ID,
    tenantId: TENANT_ID,
    tripId: TRIP_ID,
    branchId: null,
    saleGroupId: '01900000-0000-7000-8000-000000009702',
    saleIdempotencyKey: 'online-sale-0001',
    cashShiftId: null,
    folio: 'WEB-000001',
    seatNumber: 1,
    originStopId: STOP_S0,
    destinationStopId: STOP_S3,
    passengerName: 'Pasajera Online Demo',
    passengerPhone: '4430000000',
    passengerType: 'ADULT',
    priceCents: 6000,
    taxRateBps: 1600,
    taxCents: 828,
    paymentMethod: 'MERCADOPAGO',
    paymentStatus: 'PAID',
    saleChannel: 'WEB_PWA',
    status: 'ACTIVE',
    conflictFlag: false,
    qrToken: 'URBT1.online.seed-signature',
    boardedAt: null,
    terminalId: null,
    createdByUserId: null,
    createdAt: BASE_TS,
    updatedAt: BASE_TS,
    deletedAt: null,
  };
}

function seedStore(): void {
  const base = { tenantId: TENANT_ID, createdAt: BASE_TS, updatedAt: BASE_TS, deletedAt: null };
  const tenant = {
    id: TENANT_ID,
    businessName: 'Transportes Sierra Azul S.A. de C.V.',
    commercialName: 'Sierra Azul',
    rfc: 'TSA010101ABC',
    logoUrl: null,
    primaryColor: '#2563EB',
    syncEndpointUrl: null,
    activePaymentGateways: ['mercadopago', 'conekta'],
    createdAt: BASE_TS,
    updatedAt: BASE_TS,
    deletedAt: null,
  };
  const users: User[] = [
    { ...base, id: OWNER_ID, fullName: 'Laura Mendoza', role: 'OWNER', pinHash: ownerPinHash, isActive: true },
    {
      ...base,
      id: DISPATCHER_ID,
      fullName: 'Ana Torres',
      role: 'DISPATCHER',
      pinHash: dispatcherPinHash,
      isActive: true,
    },
    {
      ...base,
      id: DRIVER_USER_ID,
      fullName: 'Luis Ramirez',
      role: 'DRIVER',
      pinHash: driverPinHash,
      isActive: true,
    },
  ];
  const route: Route = {
    ...base,
    id: ROUTE_ID,
    name: 'Morelia - Patzcuaro',
    originName: 'Morelia',
    destinationName: 'Patzcuaro',
    scheduleMode: 'FIXED_SCHEDULE',
    allowsIntermediateStops: true,
    minPassengersToDepart: 2,
    fixedScheduleCutoffMinutes: 15,
    driverCommissionBps: 1000,
    isActive: true,
  };
  const stops: RouteStop[] = [
    [STOP_S0, 'Morelia', 0, 0],
    [STOP_S1, 'Cointzio', 1, 20],
    [STOP_S2, 'Tiripetio', 2, 40],
    [STOP_S3, 'Patzcuaro', 3, 60],
  ].map(([id, stopName, stopOrder, estimatedMinutesFromOrigin]) => ({
    ...base,
    id: id as string,
    routeId: ROUTE_ID,
    branchId: null,
    stopName: stopName as string,
    stopOrder: stopOrder as number,
    estimatedMinutesFromOrigin: estimatedMinutesFromOrigin as number,
  }));
  const vehicle: Vehicle = {
    ...base,
    id: VEHICLE_ID,
    economicNumber: 'U-14',
    plateNumber: 'ABC-123-D',
    model: 'Nissan Urvan NV350',
    seatLayout: createUrvan15Layout(),
    totalSeats: 15,
  };
  const trip: Trip = {
    ...base,
    id: TRIP_ID,
    routeId: ROUTE_ID,
    vehicleId: VEHICLE_ID,
    driverId: null,
    departureDate: '2030-01-15',
    scheduledTime: '08:30',
    mode: 'FIXED_SCHEDULE',
    status: 'SCHEDULED',
    departedAt: null,
    arrivedAt: null,
  };

  store.tenants.push(tenant);
  store.users.push(...users);
  store.routes.push(route);
  store.stops.push(...stops);
  store.vehicles.push(vehicle);
  store.trips.push(trip);
  store.tickets.push(makeOnlineTicket());
}

beforeEach(async () => {
  store = createInMemoryStore();
  events = [];
  current = new Date(BASE_TS);
  seedStore();

  const uow = createInMemoryUnitOfWork(store);
  const clock = { now: () => new Date(current.getTime()) };
  const ids = createUuidV7Generator(clock.now);
  const qrSigner = createNodeQrTokenSigner(QR_SECRET);
  tokenService = createAccessTokenService({
    secret: JWT_SECRET,
    issuer: 'urbanti-api',
    audience: 'urbanti',
    ttlSeconds: 600,
    now: clock.now,
  });
  const authenticateWithPin = new AuthenticateWithPinUseCase({ uow, clock, ids, pinHasher });
  const refreshTokenDeps = {
    uow,
    clock,
    ids,
    generator: createNodeRefreshTokenGenerator(),
    hasher: createNodeRefreshTokenHasher(),
    config: { ttlSeconds: 3600 },
  };
  const issueRefreshToken = new IssueRefreshTokenUseCase(refreshTokenDeps);
  const rotateRefreshToken = new RotateRefreshTokenUseCase(refreshTokenDeps);
  const revokeRefreshToken = new RevokeRefreshTokenUseCase(refreshTokenDeps);
  const reconcileSyncedTicket = new ReconcileSyncedPosTicketUseCase({
    uow,
    clock,
    ids,
    qrSigner,
    events: {
      publish(event) {
        events.push(event);
      },
    },
  });

  server = await startTestServer({
    clock: clock.now,
    services: {
      tokenService,
      authenticateWithPin,
      issueRefreshToken,
      rotateRefreshToken,
      revokeRefreshToken,
      reconcileSyncedTicket,
      patchSyncedTicket: new PatchSyncedTicketUseCase({ uow, clock, ids }),
      deleteSyncedTicket: new DeleteSyncedTicketUseCase({ uow, clock, ids }),
      listTicketChanges: new ListTicketChangesUseCase({ uow }),
    },
  });
});

afterEach(async () => {
  await closeTestServers();
});

async function postJson(
  path: string,
  body: unknown,
  token?: string,
): Promise<{ status: number; headers: Headers; body: unknown }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${server.baseUrl}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Non-JSON error bodies fail the type-specific assertions below.
  }
  return { status: response.status, headers: response.headers, body: parsed };
}

async function login(
  userId: string,
  pin: string,
  terminalId = 'CAJA-01',
): Promise<{ status: number; body: LoginBody }> {
  const response = await postJson('/api/auth/login', {
    tenantId: TENANT_ID,
    userId,
    pin,
    terminalId,
  });
  return { status: response.status, body: response.body as LoginBody };
}

async function dispatcherToken(terminalId = 'CAJA-01'): Promise<string> {
  const response = await login(DISPATCHER_ID, '135790', terminalId);
  expect(response.status).toBe(200);
  return response.body.accessToken;
}

function upload(token: string | undefined, tickets: Ticket[]) {
  return postJson('/api/sync/upload', { tickets }, token);
}

async function sendJson(
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<{ status: number; headers: Headers; body: unknown }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${server.baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Keep raw text for diagnostics.
  }
  return { status: response.status, headers: response.headers, body: parsed };
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const segment = token.split('.')[1] ?? '';
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>;
}

describe('POST /api/auth/login', () => {
  it('issues a signed bearer token for a dispatcher PIN and audits the success without leaking secrets', async () => {
    const response = await postJson('/api/auth/login', {
      tenantId: TENANT_ID,
      userId: DISPATCHER_ID,
      pin: '135790',
      terminalId: 'CAJA-01',
    });

    expect(response.status).toBe(200);
    const body = response.body as LoginBody;
    expect(body.tokenType).toBe('Bearer');
    expect(body.accessToken.split('.')).toHaveLength(3);
    expect(body.expiresInSeconds).toBe(600);
    expect(body.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.refreshExpiresInSeconds).toBe(3600);
    expect(body.refreshTokenExpiresAt).toBe('2030-01-15T11:00:00.000Z');
    expect(body.lease).toMatchObject({
      tenantId: TENANT_ID,
      userId: DISPATCHER_ID,
      role: 'DISPATCHER',
      terminalId: 'CAJA-01',
      issuedAt: BASE_TS,
      expiresAt: '2030-01-15T22:00:00.000Z',
    });
    expect(body.user).toEqual({
      id: DISPATCHER_ID,
      tenantId: TENANT_ID,
      fullName: 'Ana Torres',
      role: 'DISPATCHER',
      isActive: true,
    });
    expect('pinHash' in body.user).toBe(false);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('135790');
    expect(serialized).not.toContain('pbkdf2');

    const claims = await tokenService.verify(body.accessToken);
    expect(claims).toMatchObject({
      userId: DISPATCHER_ID,
      tenantId: TENANT_ID,
      role: 'DISPATCHER',
      terminalId: 'CAJA-01',
    });
    expect(store.auditLogs).toHaveLength(1);
    expect(store.auditLogs[0]).toMatchObject({
      action: 'auth.pin_success',
      actorUserId: DISPATCHER_ID,
      entityType: 'user',
      entityId: DISPATCHER_ID,
    });
    expect(store.refreshTokens).toHaveLength(1);
    const stored = store.refreshTokens[0]!;
    expect(stored).toMatchObject({
      tenantId: TENANT_ID,
      userId: DISPATCHER_ID,
      role: 'DISPATCHER',
      terminalId: 'CAJA-01',
      tokenHash: sha256(body.refreshToken),
      rotatedAt: null,
      revokedAt: null,
    });
    expect(stored.tokenHash).not.toBe(body.refreshToken);
    const serializedAudit = JSON.stringify(store.auditLogs);
    expect(serializedAudit).not.toContain(body.refreshToken);
    expect(serializedAudit).not.toContain(stored.tokenHash);
  });

  it('rejects DRIVER login with 403 before issuing a token', async () => {
    const response = await login(DRIVER_USER_ID, '112233');
    expect(response.status).toBe(403);
    expect((response.body as unknown as ProblemBody).code).toBe('FORBIDDEN_ROLE');
    expect(store.auditLogs).toHaveLength(0);
  });

  it('rejects wrong PINs and locks the user after five failed attempts', async () => {
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const response = await login(DISPATCHER_ID, '000000');
      expect(response.status).toBe(401);
      expect((response.body as unknown as ProblemBody).code).toBe('INVALID_PIN');
    }

    const fifth = await login(DISPATCHER_ID, '000000');
    expect(fifth.status).toBe(429);
    expect((fifth.body as unknown as ProblemBody).code).toBe('AUTH_LOCKED');

    const correctWhileLocked = await login(DISPATCHER_ID, '135790');
    expect(correctWhileLocked.status).toBe(429);
    expect(store.auditLogs.filter((entry) => entry.action === 'auth.pin_failed')).toHaveLength(5);
    expect(store.auditLogs.some((entry) => entry.action === 'auth.pin_success')).toBe(false);
  });

  it('rejects users from another tenant without revealing whether the user exists', async () => {
    const response = await postJson('/api/auth/login', {
      tenantId: OTHER_TENANT_ID,
      userId: DISPATCHER_ID,
      pin: '135790',
      terminalId: 'CAJA-01',
    });
    expect(response.status).toBe(404);
    expect((response.body as unknown as ProblemBody).code).toBe('USER_NOT_FOUND');
  });
});

describe('POST /api/auth/refresh and /api/auth/logout', () => {
  async function loggedIn(terminalId = 'CAJA-01'): Promise<LoginBody> {
    const response = await login(DISPATCHER_ID, '135790', terminalId);
    expect(response.status).toBe(200);
    return response.body;
  }

  function refresh(refreshToken: unknown) {
    return postJson('/api/auth/refresh', { refreshToken });
  }

  function logout(refreshToken: unknown) {
    return postJson('/api/auth/logout', { refreshToken });
  }

  it('rotates the refresh token atomically, issues a new access token and stores only hashes', async () => {
    const session = await loggedIn();
    current = new Date('2030-01-15T10:05:00.000Z');

    const response = await refresh(session.refreshToken);
    expect(response.status).toBe(200);
    const body = response.body as RefreshBody;
    expect(body.tokenType).toBe('Bearer');
    expect(body.accessToken.split('.')).toHaveLength(3);
    expect(body.expiresInSeconds).toBe(600);
    expect(body.accessTokenExpiresAt).toBe('2030-01-15T10:15:00.000Z');
    expect(body.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.refreshToken).not.toBe(session.refreshToken);
    expect(body.refreshExpiresInSeconds).toBe(3600);
    expect(body.refreshTokenExpiresAt).toBe('2030-01-15T11:05:00.000Z');
    expect(body.user).toEqual({
      id: DISPATCHER_ID,
      tenantId: TENANT_ID,
      fullName: 'Ana Torres',
      role: 'DISPATCHER',
      isActive: true,
    });
    expect('pinHash' in body.user).toBe(false);

    const claims = await tokenService.verify(body.accessToken);
    expect(claims).toMatchObject({
      userId: DISPATCHER_ID,
      tenantId: TENANT_ID,
      role: 'DISPATCHER',
      terminalId: 'CAJA-01',
    });

    expect(store.refreshTokens).toHaveLength(2);
    const first = store.refreshTokens[0]!;
    const second = store.refreshTokens[1]!;
    expect(first).toMatchObject({
      rotatedAt: '2030-01-15T10:05:00.000Z',
      revokedAt: '2030-01-15T10:05:00.000Z',
      revokedReason: 'ROTATED',
      replacedByTokenId: second.id,
    });
    expect(second).toMatchObject({
      familyId: first.familyId,
      tokenHash: sha256(body.refreshToken),
      issuedAt: '2030-01-15T10:05:00.000Z',
      expiresAt: '2030-01-15T11:05:00.000Z',
      rotatedAt: null,
      revokedAt: null,
    });

    const rotatedAudit = store.auditLogs.find((entry) => entry.action === REFRESH_AUTH_ACTIONS.rotated);
    expect(rotatedAudit).toBeDefined();
    expect(JSON.parse(rotatedAudit!.metadataJson)).toMatchObject({
      familyId: first.familyId,
      previousTokenId: first.id,
      tokenId: second.id,
      terminalId: 'CAJA-01',
    });
    const serializedAudit = JSON.stringify(store.auditLogs);
    expect(serializedAudit).not.toContain(session.refreshToken);
    expect(serializedAudit).not.toContain(body.refreshToken);
    expect(serializedAudit).not.toContain(first.tokenHash);
    expect(serializedAudit).not.toContain(second.tokenHash);
  });

  it('detects replay of a rotated token, revokes the family and returns 401 REFRESH_TOKEN_REUSED', async () => {
    const session = await loggedIn();
    const rotatedResponse = await refresh(session.refreshToken);
    expect(rotatedResponse.status).toBe(200);
    const rotated = rotatedResponse.body as RefreshBody;

    current = new Date('2030-01-15T10:06:00.000Z');
    const replay = await refresh(session.refreshToken);
    expect(replay.status).toBe(401);
    expect((replay.body as ProblemBody).code).toBe('REFRESH_TOKEN_REUSED');

    const first = store.refreshTokens[0]!;
    const second = store.refreshTokens[1]!;
    expect(first.revokedReason).toBe('ROTATED');
    expect(second).toMatchObject({
      revokedAt: '2030-01-15T10:06:00.000Z',
      revokedReason: 'REUSE_DETECTED',
    });
    expect(
      store.auditLogs.filter((entry) => entry.action === REFRESH_AUTH_ACTIONS.reuseDetected),
    ).toHaveLength(1);

    // The successor handed to the legitimate client is now revoked as well.
    const successor = await refresh(rotated.refreshToken);
    expect(successor.status).toBe(401);
    expect((successor.body as ProblemBody).code).toBe('REFRESH_TOKEN_INVALID');

    const serializedAudit = JSON.stringify(store.auditLogs);
    expect(serializedAudit).not.toContain(session.refreshToken);
    expect(serializedAudit).not.toContain(rotated.refreshToken);
    expect(serializedAudit).not.toContain(first.tokenHash);
    expect(serializedAudit).not.toContain(second.tokenHash);
  });

  it('serializes concurrent refreshes: exactly one succeeds and the loser triggers reuse detection', async () => {
    const session = await loggedIn();

    const responses = await Promise.all([refresh(session.refreshToken), refresh(session.refreshToken)]);
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([200, 401]);

    const rejected = responses.find((response) => response.status === 401)!;
    expect((rejected.body as ProblemBody).code).toBe('REFRESH_TOKEN_REUSED');
    const accepted = responses.find((response) => response.status === 200)!;
    const winner = accepted.body as RefreshBody;

    expect(store.refreshTokens).toHaveLength(2);
    expect(store.refreshTokens[1]).toMatchObject({ revokedReason: 'REUSE_DETECTED' });
    const next = await refresh(winner.refreshToken);
    expect(next.status).toBe(401);
    expect((next.body as ProblemBody).code).toBe('REFRESH_TOKEN_INVALID');
  });

  it('rejects expired refresh tokens with 401 REFRESH_TOKEN_EXPIRED', async () => {
    const session = await loggedIn();
    current = new Date('2030-01-15T11:00:00.001Z');

    const expired = await refresh(session.refreshToken);
    expect(expired.status).toBe(401);
    expect((expired.body as ProblemBody).code).toBe('REFRESH_TOKEN_EXPIRED');
    expect(store.refreshTokens[0]).toMatchObject({ revokedReason: 'TOKEN_EXPIRED' });

    const again = await refresh(session.refreshToken);
    expect(again.status).toBe(401);
    expect((again.body as ProblemBody).code).toBe('REFRESH_TOKEN_EXPIRED');
  });

  it('revokes the family and denies refresh once the user is deactivated', async () => {
    const session = await loggedIn();
    store.users.find((user) => user.id === DISPATCHER_ID)!.isActive = false;

    const denied = await refresh(session.refreshToken);
    expect(denied.status).toBe(403);
    expect((denied.body as ProblemBody).code).toBe('USER_INACTIVE');
    expect(store.refreshTokens[0]).toMatchObject({ revokedReason: 'USER_DENIED' });
    expect(store.auditLogs.some((entry) => entry.action === REFRESH_AUTH_ACTIONS.denied)).toBe(true);

    store.users.find((user) => user.id === DISPATCHER_ID)!.isActive = true;
    const afterReactivation = await refresh(session.refreshToken);
    expect(afterReactivation.status).toBe(401);
    expect((afterReactivation.body as ProblemBody).code).toBe('REFRESH_TOKEN_INVALID');
  });

  it('revokes the whole family on logout and stays silent for unknown tokens', async () => {
    const session = await loggedIn();
    const rotatedResponse = await refresh(session.refreshToken);
    expect(rotatedResponse.status).toBe(200);
    const rotated = rotatedResponse.body as RefreshBody;

    const loggedOut = await logout(session.refreshToken);
    expect(loggedOut.status).toBe(204);
    expect(loggedOut.body).toBe('');

    expect(store.refreshTokens[1]).toMatchObject({ revokedReason: 'LOGOUT' });
    const afterLogout = await refresh(rotated.refreshToken);
    expect(afterLogout.status).toBe(401);
    expect((afterLogout.body as ProblemBody).code).toBe('REFRESH_TOKEN_INVALID');
    expect(store.auditLogs.filter((entry) => entry.action === REFRESH_AUTH_ACTIONS.loggedOut)).toHaveLength(1);

    const unknown = await logout('Z'.repeat(43));
    expect(unknown.status).toBe(204);
    expect(store.auditLogs.filter((entry) => entry.action === REFRESH_AUTH_ACTIONS.loggedOut)).toHaveLength(1);
  });

  it('validates refresh/logout payloads strictly and rejects unknown tokens safely', async () => {
    const unknown = await refresh('Q'.repeat(43));
    expect(unknown.status).toBe(401);
    expect((unknown.body as ProblemBody).code).toBe('REFRESH_TOKEN_INVALID');

    const malformed = await refresh('short');
    expect(malformed.status).toBe(400);
    expect((malformed.body as ProblemBody).code).toBe('VALIDATION_ERROR');

    const extraField = await postJson('/api/auth/refresh', {
      refreshToken: 'Q'.repeat(43),
      tenantId: OTHER_TENANT_ID,
    });
    expect(extraField.status).toBe(400);
    expect((extraField.body as ProblemBody).code).toBe('VALIDATION_ERROR');

    const badLogout = await logout('short');
    expect(badLogout.status).toBe(400);
    expect((badLogout.body as ProblemBody).code).toBe('VALIDATION_ERROR');
  });
});

describe('POST /api/sync/upload', () => {
  it('requires a valid bearer token', async () => {
    const missing = await upload(undefined, [makeTicket({})]);
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toBe('Bearer');
    expect((missing.body as ProblemBody).code).toBe('AUTH_TOKEN_INVALID');

    const malformedHeader = await fetch(`${server.baseUrl}/api/sync/upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Token abc.def.ghi' },
      body: JSON.stringify({ tickets: [makeTicket({})] }),
    });
    expect(malformedHeader.status).toBe(401);

    const tampered = await upload(`${await dispatcherToken()}x`, [makeTicket({})]);
    expect(tampered.status).toBe(401);
    expect((tampered.body as ProblemBody).code).toBe('AUTH_TOKEN_INVALID');
    expect(store.tickets).toHaveLength(1);
  });

  it('accepts the physical POS ticket, reassigns the conflicting online ticket and reissues its QR', async () => {
    const token = await dispatcherToken();
    const posTicket = makeTicket({});
    const response = await upload(token, [posTicket]);

    expect(response.status).toBe(200);
    const body = response.body as SyncBody;
    expect(body.summary).toEqual({ received: 1, applied: 1, replayed: 0 });
    expect(body.results).toHaveLength(1);
    expect(body.results[0]).toMatchObject({
      index: 0,
      ticketId: posTicket.id,
      folio: posTicket.folio,
      replayed: false,
      status: 'ACTIVE',
      seatNumber: 1,
    });
    expect(body.results[0]?.resolutions).toEqual([
      {
        ticketId: ONLINE_TICKET_ID,
        resolution: 'REASSIGNED',
        previousSeatNumber: 1,
        newSeatNumber: 2,
        creditCents: 0,
      },
    ]);

    expect(store.tickets).toHaveLength(2);
    const storedOnline = store.tickets.find((ticket) => ticket.id === ONLINE_TICKET_ID);
    expect(storedOnline).toMatchObject({ seatNumber: 2, status: 'ACTIVE', updatedAt: BASE_TS });
    expect(storedOnline?.qrToken).not.toBe('URBT1.online.seed-signature');
    expect(storedOnline?.qrToken.startsWith('URBT1.')).toBe(true);

    const verifier = {
      async verify(data: string, signature: string): Promise<boolean> {
        return createHmac('sha256', QR_SECRET).update(data).digest('base64url') === signature;
      },
    };
    const qrPayload = await verifyTicketQrToken(storedOnline?.qrToken ?? '', verifier);
    expect(qrPayload).toMatchObject({
      tid: TENANT_ID,
      tk: ONLINE_TICKET_ID,
      tr: TRIP_ID,
      sn: 2,
      folio: 'WEB-000001',
    });

    const storedPos = store.tickets.find((ticket) => ticket.id === posTicket.id);
    expect(storedPos).toMatchObject({ seatNumber: 1, terminalId: 'CAJA-01', saleChannel: 'POS_OFFLINE' });

    const audit = store.auditLogs.find((entry) => entry.action === 'sync.conflict_reassigned');
    expect(audit).toBeDefined();
    expect(audit).toMatchObject({
      actorUserId: DISPATCHER_ID,
      entityType: 'ticket',
      entityId: ONLINE_TICKET_ID,
    });
    expect(JSON.parse(audit?.metadataJson ?? '{}')).toMatchObject({
      physicalTicketId: posTicket.id,
      physicalFolio: posTicket.folio,
      tripId: TRIP_ID,
      terminalId: 'CAJA-01',
      previousSeatNumber: 1,
      newSeatNumber: 2,
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'ticket.conflict_resolved',
      physicalTicketId: posTicket.id,
      affectedTicketId: ONLINE_TICKET_ID,
      resolution: 'REASSIGNED',
      previousSeatNumber: 1,
      newSeatNumber: 2,
    });
  });

  it('is idempotent when the same ticket batch is replayed', async () => {
    const token = await dispatcherToken();
    const posTicket = makeTicket({});
    const first = await upload(token, [posTicket]);
    expect(first.status).toBe(200);
    const auditCountAfterFirst = store.auditLogs.length;
    const eventCountAfterFirst = events.length;

    const replay = await upload(token, [posTicket]);
    expect(replay.status).toBe(200);
    const body = replay.body as SyncBody;
    expect(body.summary).toEqual({ received: 1, applied: 0, replayed: 1 });
    expect(body.results[0]).toMatchObject({
      ticketId: posTicket.id,
      replayed: true,
      seatNumber: 1,
      resolutions: [],
    });
    expect(store.tickets).toHaveLength(2);
    expect(store.auditLogs).toHaveLength(auditCountAfterFirst);
    expect(events).toHaveLength(eventCountAfterFirst);
  });

  it('processes a multi-ticket batch sequentially and reports indices', async () => {
    const token = await dispatcherToken();
    const first = makeTicket({
      id: '01900000-0000-7000-8000-000000009811',
      saleIdempotencyKey: 'caja01-sale-0011',
      folio: 'CAJA-01-FAC-000011',
      seatNumber: 3,
    });
    const second = makeTicket({
      id: '01900000-0000-7000-8000-000000009812',
      saleIdempotencyKey: 'caja01-sale-0012',
      folio: 'CAJA-01-FAC-000012',
      seatNumber: 4,
    });

    const response = await upload(token, [first, second]);
    expect(response.status).toBe(200);
    const body = response.body as SyncBody;
    expect(body.summary).toEqual({ received: 2, applied: 2, replayed: 0 });
    expect(body.results.map((item) => [item.index, item.ticketId, item.seatNumber])).toEqual([
      [0, first.id, 3],
      [1, second.id, 4],
    ]);
    expect(store.tickets).toHaveLength(3);
    expect(events).toHaveLength(0);
  });

  it('rejects a ticket whose tenantId or terminalId differs from the signed token context', async () => {
    const token = await dispatcherToken('CAJA-01');

    const wrongTenant = await upload(token, [makeTicket({ tenantId: OTHER_TENANT_ID })]);
    expect(wrongTenant.status).toBe(400);
    expect((wrongTenant.body as ProblemBody).code).toBe('VALIDATION_ERROR');

    const wrongTerminal = await upload(token, [makeTicket({ terminalId: 'CAJA-02' })]);
    expect(wrongTerminal.status).toBe(400);
    expect((wrongTerminal.body as ProblemBody).code).toBe('VALIDATION_ERROR');

    expect(store.tickets).toHaveLength(1);
  });

  it('returns 403 when a DRIVER token tries to upload tickets', async () => {
    const driverToken = await tokenService.issue({
      userId: DRIVER_USER_ID,
      tenantId: TENANT_ID,
      role: 'DRIVER',
      terminalId: 'CAJA-01',
    });
    const response = await upload(driverToken.token, [makeTicket({})]);
    expect(response.status).toBe(403);
    expect((response.body as ProblemBody).code).toBe('FORBIDDEN_ROLE');
    expect(store.tickets).toHaveLength(1);
  });

  it('rejects overlapping physical POS tickets on the same seat with a deterministic conflict', async () => {
    const caja01Token = await dispatcherToken('CAJA-01');
    const first = await upload(caja01Token, [makeTicket({})]);
    expect(first.status).toBe(200);

    const caja02Token = await dispatcherToken('CAJA-02');
    const secondTicket = makeTicket({
      id: '01900000-0000-7000-8000-000000009821',
      saleIdempotencyKey: 'caja02-sale-0001',
      folio: 'CAJA-02-FAC-000001',
      terminalId: 'CAJA-02',
      seatNumber: 1,
    });
    const second = await upload(caja02Token, [secondTicket]);
    expect(second.status).toBe(409);
    expect((second.body as ProblemBody).code).toBe('PHYSICAL_TICKET_CONFLICT');
    expect(store.tickets).toHaveLength(2);
    expect(store.tickets.some((ticket) => ticket.id === secondTicket.id)).toBe(false);
  });

  it('resolves POS-POS conflicts deterministically by timestamp: the newer physical ticket is reassigned with a new QR', async () => {
    const caja01Token = await dispatcherToken('CAJA-01');
    const older = makeTicket({
      id: '01900000-0000-7000-8000-000000009822',
      saleIdempotencyKey: 'caja01-sale-0022',
      folio: 'CAJA-01-FAC-000022',
      seatNumber: 3,
      terminalId: 'CAJA-01',
      createdAt: '2030-01-15T09:55:00.000Z',
      updatedAt: '2030-01-15T09:55:00.000Z',
    });
    const first = await upload(caja01Token, [older]);
    expect(first.status).toBe(200);

    const caja02Token = await dispatcherToken('CAJA-02');
    const newer = makeTicket({
      id: '01900000-0000-7000-8000-000000009823',
      saleIdempotencyKey: 'caja02-sale-0023',
      folio: 'CAJA-02-FAC-000023',
      seatNumber: 3,
      terminalId: 'CAJA-02',
      createdAt: BASE_TS,
      updatedAt: BASE_TS,
    });
    const second = await upload(caja02Token, [newer]);
    expect(second.status).toBe(200);
    const body = second.body as SyncBody;
    expect(body.summary).toEqual({ received: 1, applied: 1, replayed: 0 });
    expect(body.results[0]).toMatchObject({
      ticketId: newer.id,
      seatNumber: 2,
      status: 'ACTIVE',
      replayed: false,
    });
    expect(body.results[0]?.resolutions).toEqual([
      {
        ticketId: newer.id,
        resolution: 'REASSIGNED',
        previousSeatNumber: 3,
        newSeatNumber: 2,
        creditCents: 0,
      },
    ]);

    const storedOlder = store.tickets.find((ticket) => ticket.id === older.id)!;
    expect(storedOlder).toMatchObject({ seatNumber: 3, status: 'ACTIVE', conflictFlag: true, updatedAt: BASE_TS });
    const storedNewer = store.tickets.find((ticket) => ticket.id === newer.id)!;
    expect(storedNewer).toMatchObject({
      seatNumber: 2,
      status: 'ACTIVE',
      conflictFlag: true,
      updatedAt: BASE_TS,
    });
    expect(storedNewer.qrToken).not.toBe(newer.qrToken);

    const verifier = {
      async verify(data: string, signature: string): Promise<boolean> {
        return createHmac('sha256', QR_SECRET).update(data).digest('base64url') === signature;
      },
    };
    const qrPayload = await verifyTicketQrToken(storedNewer.qrToken, verifier);
    expect(qrPayload).toMatchObject({ tid: TENANT_ID, tk: newer.id, tr: TRIP_ID, sn: 2, folio: newer.folio });

    const audit = store.auditLogs.find(
      (entry) => entry.action === 'sync.conflict_reassigned' && entry.entityId === newer.id,
    );
    expect(audit).toBeDefined();
    expect(JSON.parse(audit?.metadataJson ?? '{}')).toMatchObject({
      conflictingTicketId: older.id,
      previousSeatNumber: 3,
      newSeatNumber: 2,
      terminalId: 'CAJA-02',
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'ticket.conflict_resolved',
      physicalTicketId: older.id,
      affectedTicketId: newer.id,
      resolution: 'REASSIGNED',
      previousSeatNumber: 3,
      newSeatNumber: 2,
    });
  });

  it('validates the upload batch schema with RFC 9457 errors', async () => {
    const token = await dispatcherToken();
    const empty = await postJson('/api/sync/upload', { tickets: [] }, token);
    expect(empty.status).toBe(400);
    expect(empty.headers.get('content-type')).toContain('application/problem+json');
    expect((empty.body as ProblemBody).code).toBe('VALIDATION_ERROR');

    const unexpectedTenantField = await postJson(
      '/api/sync/upload',
      { tickets: [makeTicket({})], tenantId: OTHER_TENANT_ID },
      token,
    );
    expect(unexpectedTenantField.status).toBe(400);
    expect((unexpectedTenantField.body as ProblemBody).code).toBe('VALIDATION_ERROR');
  });
});

describe('JWT tenant_id claim for PowerSync', () => {
  it('issues both tid and tenant_id matching the authenticated tenant', async () => {
    const issued = await tokenService.issue({
      userId: DISPATCHER_ID,
      tenantId: TENANT_ID,
      role: 'DISPATCHER',
      terminalId: 'CAJA-01',
    });
    const payload = decodeJwtPayload(issued.token);
    expect(payload.tid).toBe(TENANT_ID);
    expect(payload.tenant_id).toBe(TENANT_ID);
    const claims = await tokenService.verify(issued.token);
    expect(claims.tenantId).toBe(TENANT_ID);
  });

  it('rejects a signed token whose tenant_id claim does not match tid', async () => {
    const { SignJWT } = await import('jose');
    const forged = await new SignJWT({
      tid: TENANT_ID,
      tenant_id: OTHER_TENANT_ID,
      role: 'DISPATCHER',
      terminalId: 'CAJA-01',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(DISPATCHER_ID)
      .setJti('01900000-0000-7000-8000-000000009999')
      .setIssuer('urbanti-api')
      .setAudience('urbanti')
      .setIssuedAt(Math.floor(current.getTime() / 1000))
      .setExpirationTime(Math.floor(current.getTime() / 1000) + 600)
      .sign(new TextEncoder().encode(JWT_SECRET));

    await expect(tokenService.verify(forged)).rejects.toThrow();
    const response = await upload(forged, [makeTicket({})]);
    expect(response.status).toBe(401);
    expect((response.body as ProblemBody).code).toBe('AUTH_TOKEN_INVALID');
  });
});

describe('PUT/PATCH/DELETE /api/sync/tickets and GET /api/sync/changes', () => {
  interface MutationItemResult {
    index: number;
    ticketId: string;
    replayed: boolean;
    status: string;
    boardedAt: string | null;
    deletedAt: string | null;
    updatedAt: string;
  }
  interface MutationsBody {
    results: MutationItemResult[];
    summary: { received: number; applied: number; replayed: number };
  }
  interface ChangesBody {
    tickets: Ticket[];
    nextCursor: { updatedAt: string; id: string } | null;
    hasMore: boolean;
  }

  function patchBody(ticketId: string, baseUpdatedAt: string, boardedAt = '2030-01-15T10:05:00.000Z') {
    return { mutations: [{ ticketId, baseUpdatedAt, boardedAt }] };
  }

  it('accepts PUT /tickets as an alias of upload', async () => {
    const token = await dispatcherToken();
    const ticket = makeTicket({
      id: '01900000-0000-7000-8000-000000009831',
      saleIdempotencyKey: 'caja01-sale-0031',
      folio: 'CAJA-01-FAC-000031',
      seatNumber: 5,
    });
    const response = await sendJson('PUT', '/api/sync/tickets', { tickets: [ticket] }, token);
    expect(response.status).toBe(200);
    const body = response.body as SyncBody & { results: Array<{ updatedAt: string }> };
    expect(body.summary).toEqual({ received: 1, applied: 1, replayed: 0 });
    expect(body.results[0]).toMatchObject({ ticketId: ticket.id, seatNumber: 5, updatedAt: BASE_TS });
  });

  it('boards a ticket with PATCH, replays idempotently and rejects stale versions with 409', async () => {
    const token = await dispatcherToken('CAJA-01');
    const ticket = makeTicket({
      id: '01900000-0000-7000-8000-000000009832',
      saleIdempotencyKey: 'caja01-sale-0032',
      folio: 'CAJA-01-FAC-000032',
      seatNumber: 6,
    });
    expect((await upload(token, [ticket])).status).toBe(200);

    const boarded = await sendJson(
      'PATCH',
      '/api/sync/tickets',
      patchBody(ticket.id, BASE_TS),
      token,
    );
    expect(boarded.status).toBe(200);
    const body = boarded.body as MutationsBody;
    expect(body.summary).toEqual({ received: 1, applied: 1, replayed: 0 });
    expect(body.results[0]).toMatchObject({
      ticketId: ticket.id,
      replayed: false,
      status: 'BOARDED',
      boardedAt: '2030-01-15T10:05:00.000Z',
      updatedAt: '2030-01-15T10:00:00.001Z',
    });

    const replay = await sendJson(
      'PATCH',
      '/api/sync/tickets',
      patchBody(ticket.id, BASE_TS),
      token,
    );
    expect(replay.status).toBe(200);
    expect((replay.body as MutationsBody).summary).toEqual({ received: 1, applied: 0, replayed: 1 });
    expect((replay.body as MutationsBody).results[0]?.status).toBe('BOARDED');

    const conflict = await sendJson(
      'PATCH',
      '/api/sync/tickets',
      patchBody(ONLINE_TICKET_ID, BASE_TS),
      token,
    );
    expect(conflict.status).toBe(403);
    expect((conflict.body as ProblemBody).code).toBe('SYNC_TERMINAL_MISMATCH');

    const otherTicket = makeTicket({
      id: '01900000-0000-7000-8000-000000009833',
      saleIdempotencyKey: 'caja01-sale-0033',
      folio: 'CAJA-01-FAC-000033',
      seatNumber: 7,
    });
    expect((await upload(token, [otherTicket])).status).toBe(200);
    const stale = await sendJson(
      'PATCH',
      '/api/sync/tickets',
      patchBody(otherTicket.id, '2030-01-15T09:59:59.000Z'),
      token,
    );
    expect(stale.status).toBe(409);
    expect((stale.body as ProblemBody).code).toBe('SYNC_VERSION_CONFLICT');

    expect(store.auditLogs.filter((entry) => entry.action === 'sync.ticket_boarded')).toHaveLength(1);
  });

  it('soft-deletes with DELETE as CANCELLED tombstone and forbids mutating cancelled tickets', async () => {
    const token = await dispatcherToken('CAJA-01');
    const ticket = makeTicket({
      id: '01900000-0000-7000-8000-000000009834',
      saleIdempotencyKey: 'caja01-sale-0034',
      folio: 'CAJA-01-FAC-000034',
      seatNumber: 8,
    });
    expect((await upload(token, [ticket])).status).toBe(200);

    const deleted = await sendJson(
      'DELETE',
      '/api/sync/tickets',
      { mutations: [{ ticketId: ticket.id, baseUpdatedAt: BASE_TS }] },
      token,
    );
    expect(deleted.status).toBe(200);
    const body = deleted.body as MutationsBody;
    expect(body.results[0]).toMatchObject({
      ticketId: ticket.id,
      replayed: false,
      status: 'CANCELLED',
      deletedAt: '2030-01-15T10:00:00.001Z',
    });
    const stored = store.tickets.find((row) => row.id === ticket.id);
    expect(stored).toMatchObject({ status: 'CANCELLED', deletedAt: '2030-01-15T10:00:00.001Z' });

    const replay = await sendJson(
      'DELETE',
      '/api/sync/tickets',
      { mutations: [{ ticketId: ticket.id, baseUpdatedAt: BASE_TS }] },
      token,
    );
    expect(replay.status).toBe(200);
    expect((replay.body as MutationsBody).summary.replayed).toBe(1);

    const patchCancelled = await sendJson(
      'PATCH',
      '/api/sync/tickets',
      patchBody(ticket.id, BASE_TS),
      token,
    );
    expect(patchCancelled.status).toBe(409);
    expect((patchCancelled.body as ProblemBody).code).toBe('TICKET_CANCELLED');

    const boardedTicket = makeTicket({
      id: '01900000-0000-7000-8000-000000009835',
      saleIdempotencyKey: 'caja01-sale-0035',
      folio: 'CAJA-01-FAC-000035',
      seatNumber: 9,
    });
    expect((await upload(token, [boardedTicket])).status).toBe(200);
    expect(
      (await sendJson('PATCH', '/api/sync/tickets', patchBody(boardedTicket.id, BASE_TS), token)).status,
    ).toBe(200);
    const deleteBoarded = await sendJson(
      'DELETE',
      '/api/sync/tickets',
      { mutations: [{ ticketId: boardedTicket.id, baseUpdatedAt: '2030-01-15T10:00:00.001Z' }] },
      token,
    );
    expect(deleteBoarded.status).toBe(409);
    expect((deleteBoarded.body as ProblemBody).code).toBe('TICKET_ALREADY_BOARDED');
    expect(store.auditLogs.filter((entry) => entry.action === 'sync.ticket_cancelled')).toHaveLength(1);
  });

  it('rejects mutations from a different terminal with 403 SYNC_TERMINAL_MISMATCH', async () => {
    const caja01 = await dispatcherToken('CAJA-01');
    const ticket = makeTicket({
      id: '01900000-0000-7000-8000-000000009836',
      saleIdempotencyKey: 'caja01-sale-0036',
      folio: 'CAJA-01-FAC-000036',
      seatNumber: 10,
    });
    expect((await upload(caja01, [ticket])).status).toBe(200);

    const caja02 = await dispatcherToken('CAJA-02');
    const response = await sendJson('PATCH', '/api/sync/tickets', patchBody(ticket.id, BASE_TS), caja02);
    expect(response.status).toBe(403);
    expect((response.body as ProblemBody).code).toBe('SYNC_TERMINAL_MISMATCH');
  });

  it('paginates tenant ticket changes with a keyset cursor and includes tombstones', async () => {
    const token = await dispatcherToken('CAJA-01');
    const ticket = makeTicket({
      id: '01900000-0000-7000-8000-000000009837',
      saleIdempotencyKey: 'caja01-sale-0037',
      folio: 'CAJA-01-FAC-000037',
      seatNumber: 11,
    });
    expect((await upload(token, [ticket])).status).toBe(200);

    const first = await sendJson('GET', '/api/sync/changes?limit=1', undefined, token);
    expect(first.status).toBe(200);
    const firstPage = first.body as ChangesBody;
    expect(firstPage.tickets).toHaveLength(1);
    expect(firstPage.tickets[0]?.id).toBe(ONLINE_TICKET_ID);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.nextCursor).toEqual({ updatedAt: BASE_TS, id: ONLINE_TICKET_ID });

    const cursorQuery = new URLSearchParams({
      since: firstPage.nextCursor!.updatedAt,
      sinceId: firstPage.nextCursor!.id,
      limit: '10',
    });
    const second = await sendJson('GET', `/api/sync/changes?${cursorQuery.toString()}`, undefined, token);
    expect(second.status).toBe(200);
    const secondPage = second.body as ChangesBody;
    expect(secondPage.tickets.map((row) => row.id)).toEqual([ticket.id]);
    expect(secondPage.hasMore).toBe(false);
    expect(secondPage.nextCursor).toEqual({ updatedAt: BASE_TS, id: ticket.id });

    // After boarding/cancelling, the tombstone and updated row are returned after the cursor.
    const deleted = await sendJson(
      'DELETE',
      '/api/sync/tickets',
      { mutations: [{ ticketId: ticket.id, baseUpdatedAt: BASE_TS }] },
      token,
    );
    expect(deleted.status).toBe(200);
    const afterCursor = new URLSearchParams({
      since: secondPage.nextCursor!.updatedAt,
      sinceId: secondPage.nextCursor!.id,
    });
    const third = await sendJson('GET', `/api/sync/changes?${afterCursor.toString()}`, undefined, token);
    expect(third.status).toBe(200);
    const thirdPage = third.body as ChangesBody;
    expect(thirdPage.tickets).toHaveLength(1);
    expect(thirdPage.tickets[0]).toMatchObject({
      id: ticket.id,
      status: 'CANCELLED',
      deletedAt: '2030-01-15T10:00:00.001Z',
    });

    const withoutToken = await sendJson('GET', '/api/sync/changes');
    expect(withoutToken.status).toBe(401);
    const invalidCursor = await sendJson('GET', '/api/sync/changes?since=2050-01-01', undefined, token);
    expect(invalidCursor.status).toBe(400);
    expect((invalidCursor.body as ProblemBody).code).toBe('VALIDATION_ERROR');
  });

  it('restricts read-only roles from mutating tickets', async () => {
    const driverToken = await tokenService.issue({
      userId: DRIVER_USER_ID,
      tenantId: TENANT_ID,
      role: 'DRIVER',
      terminalId: 'CAJA-01',
    });
    const response = await sendJson('GET', '/api/sync/changes', undefined, driverToken.token);
    expect(response.status).toBe(403);
    expect((response.body as ProblemBody).code).toBe('FORBIDDEN_ROLE');
  });
});
