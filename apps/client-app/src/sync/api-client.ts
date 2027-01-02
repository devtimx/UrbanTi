import {
  SALE_CHANNELS,
  TICKET_STATUSES,
  USER_ROLES,
  syncedPosTicketSchema,
  type DeleteSyncedTicketMutation,
  type PatchSyncedTicketMutation,
  type SyncedPosTicket,
  type Ticket,
  type TicketSyncCursor,
  type UserRole,
} from '@urbanti/shared-domain';
import { z } from 'zod';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ApiProblem {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  code?: string;
  requestId?: string;
  errors?: unknown[];
}

/** RFC 9457 Problem Details error surfaced by the UrbanTi API. */
export class ApiProblemError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly detail: string;
  readonly problem: ApiProblem;

  constructor(status: number, problem: ApiProblem, fallbackMessage = 'La API rechazó la solicitud') {
    const code = typeof problem.code === 'string' && problem.code.length > 0 ? problem.code : `HTTP_${status}`;
    const detail = typeof problem.detail === 'string' && problem.detail.length > 0 ? problem.detail : fallbackMessage;
    super(`${code}: ${detail}`);
    this.name = 'ApiProblemError';
    this.status = status;
    this.code = code;
    this.requestId = typeof problem.requestId === 'string' ? problem.requestId : null;
    this.detail = detail;
    this.problem = problem;
  }
}

/** Network/transport failure (offline, DNS, TLS). Safe to retry later. */
export class ApiNetworkError extends Error {
  constructor(message = 'No hay conexión con el servidor de sincronización') {
    super(message);
    this.name = 'ApiNetworkError';
  }
}

/** Raised when the cloud session can no longer be refreshed and re-login is required. */
export class CloudSessionExpiredError extends Error {
  readonly code: string;

  constructor(code = 'SESSION_EXPIRED', message = 'La sesión en la nube expiró; vuelve a iniciar sesión con PIN') {
    super(message);
    this.name = 'CloudSessionExpiredError';
    this.code = code;
  }
}

const isoDateTime = z
  .string()
  .min(1)
  .refine((value) => Number.isFinite(Date.parse(value)), 'Expected an ISO-8601 timestamp');

const cloudUserSchema = z.object({
  id: z.string().min(1),
  tenantId: z.string().min(1),
  fullName: z.string().min(1),
  role: z.enum(USER_ROLES),
  isActive: z.boolean(),
});

const cloudLeaseSchema = z.object({
  tenantId: z.string().min(1),
  userId: z.string().min(1),
  role: z.enum(USER_ROLES),
  terminalId: z.string().min(1),
  issuedAt: isoDateTime,
  expiresAt: isoDateTime,
});

const cloudTokensSchema = z.object({
  accessToken: z.string().min(1),
  tokenType: z.literal('Bearer'),
  expiresInSeconds: z.number().int().positive(),
  accessTokenExpiresAt: isoDateTime,
  refreshToken: z.string().min(1),
  refreshExpiresInSeconds: z.number().int().positive(),
  refreshTokenExpiresAt: isoDateTime,
});

const loginResponseSchema = cloudTokensSchema.extend({
  lease: cloudLeaseSchema,
  user: cloudUserSchema,
});

const refreshResponseSchema = cloudTokensSchema.extend({
  user: cloudUserSchema,
});

const uploadResultSchema = z.object({
  index: z.number().int().min(0),
  ticketId: z.string().min(1),
  folio: z.string().min(1),
  replayed: z.boolean(),
  status: z.enum(TICKET_STATUSES),
  seatNumber: z.number().int(),
  updatedAt: isoDateTime,
  resolutions: z.array(z.unknown()),
});

const uploadResponseSchema = z.object({
  results: z.array(uploadResultSchema),
  summary: z.object({
    received: z.number().int(),
    applied: z.number().int(),
    replayed: z.number().int(),
  }),
});

const mutationResultSchema = z.object({
  index: z.number().int().min(0),
  ticketId: z.string().min(1),
  folio: z.string().min(1),
  replayed: z.boolean(),
  status: z.enum(TICKET_STATUSES),
  seatNumber: z.number().int(),
  boardedAt: isoDateTime.nullable(),
  deletedAt: isoDateTime.nullable(),
  updatedAt: isoDateTime,
});

const mutationsResponseSchema = z.object({
  results: z.array(mutationResultSchema),
  summary: z.object({
    received: z.number().int(),
    applied: z.number().int(),
    replayed: z.number().int(),
  }),
});

const ticketSchema = z.object({
  id: z.string().min(1),
  tenantId: z.string().min(1),
  tripId: z.string().min(1),
  branchId: z.string().min(1).nullable(),
  saleGroupId: z.string().min(1),
  saleIdempotencyKey: z.string().min(1),
  cashShiftId: z.string().min(1).nullable(),
  folio: z.string().min(1),
  seatNumber: z.number().int(),
  originStopId: z.string().min(1),
  destinationStopId: z.string().min(1),
  passengerName: z.string().min(1),
  passengerPhone: z.string().nullable(),
  passengerType: z.enum(['ADULT', 'CHILD', 'INAPAM', 'STUDENT']),
  priceCents: z.number().int(),
  taxRateBps: z.number().int(),
  taxCents: z.number().int(),
  paymentMethod: z.enum(['CASH', 'CARD_TERMINAL', 'MERCADOPAGO', 'CONEKTA', 'TRANSFER']),
  paymentStatus: z.enum(['PAID', 'PENDING', 'REFUNDED']),
  saleChannel: z.enum(SALE_CHANNELS),
  status: z.enum(TICKET_STATUSES),
  conflictFlag: z.boolean(),
  qrToken: z.string().min(1),
  boardedAt: isoDateTime.nullable(),
  terminalId: z.string().nullable(),
  createdByUserId: z.string().nullable(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  deletedAt: isoDateTime.nullable(),
});

const changesResponseSchema = z.object({
  tickets: z.array(ticketSchema),
  nextCursor: z
    .object({
      updatedAt: isoDateTime,
      id: z.string().min(1),
    })
    .nullable(),
  hasMore: z.boolean(),
});

export interface CloudUser {
  id: string;
  tenantId: string;
  fullName: string;
  role: UserRole;
  isActive: boolean;
}

export interface CloudLease {
  tenantId: string;
  userId: string;
  role: UserRole;
  terminalId: string;
  issuedAt: string;
  expiresAt: string;
}

export interface CloudTokens {
  accessToken: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshExpiresInSeconds: number;
  refreshTokenExpiresAt: string;
}

export interface CloudLoginResponse extends CloudTokens {
  lease: CloudLease;
  user: CloudUser;
}

export interface CloudRefreshResponse extends CloudTokens {
  user: CloudUser;
}

export interface CloudLoginInput {
  tenantId: string;
  userId: string;
  pin: string;
  terminalId: string;
}

export interface SyncUploadResponse {
  results: Array<{
    index: number;
    ticketId: string;
    folio: string;
    replayed: boolean;
    status: Ticket['status'];
    seatNumber: number;
    updatedAt: string;
    resolutions: unknown[];
  }>;
  summary: { received: number; applied: number; replayed: number };
}

export interface SyncMutationItemResult {
  index: number;
  ticketId: string;
  folio: string;
  replayed: boolean;
  status: Ticket['status'];
  seatNumber: number;
  boardedAt: string | null;
  deletedAt: string | null;
  updatedAt: string;
}

export interface SyncMutationsResponse {
  results: SyncMutationItemResult[];
  summary: { received: number; applied: number; replayed: number };
}

export interface SyncChangesResponse {
  tickets: Ticket[];
  nextCursor: TicketSyncCursor | null;
  hasMore: boolean;
}

export interface ChangesQuery {
  since?: string;
  sinceId?: string;
  limit?: number;
}

function assertSafeEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed.length === 0) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('La URL del nodo de sincronización no es válida');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('La URL del nodo de sincronización debe usar http o https');
  }
  return trimmed;
}

/**
 * Resolves the sync backend origin. Tenant `sync_endpoint_url` (cloud VPS or
 * DDNS node) wins; otherwise `VITE_API_URL`; otherwise same-origin `/api`
 * (nginx proxies `/api/*` to the API service).
 */
export function resolveApiBaseUrl(
  tenantEndpointUrl?: string | null,
  envBaseUrl: string | undefined = import.meta.env?.VITE_API_URL,
): string {
  if (tenantEndpointUrl && tenantEndpointUrl.trim().length > 0) {
    return assertSafeEndpoint(tenantEndpointUrl);
  }
  if (envBaseUrl && envBaseUrl.trim().length > 0) {
    return assertSafeEndpoint(envBaseUrl);
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return 'http://127.0.0.1:3000';
}

/**
 * Typed HTTP client for `/api/auth/*` and `/api/sync/*`. It never stores
 * tokens: callers pass the bearer token explicitly so credential lifecycle is
 * owned by `CloudSessionManager`.
 */
export class SyncApiClient {
  private baseUrl: string;
  private readonly fetchImpl: FetchLike;
  /** Optional per-terminal API key sent to `/api/sync/*` (`X-Branch-Api-Key`). */
  private branchApiKey: string | null;

  constructor(options: { baseUrl: string; fetchImpl?: FetchLike; branchApiKey?: string | null }) {
    this.baseUrl = assertSafeEndpoint(options.baseUrl);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.branchApiKey = options.branchApiKey?.trim() || null;
  }

  setBaseUrl(baseUrl: string): void {
    this.baseUrl = assertSafeEndpoint(baseUrl);
  }

  setBranchApiKey(branchApiKey: string | null): void {
    this.branchApiKey = branchApiKey?.trim() || null;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  private url(path: string, query?: Record<string, string | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value.length > 0) search.set(key, value);
    }
    const qs = search.toString();
    return `${this.baseUrl}${path}${qs ? `?${qs}` : ''}`;
  }

  private async request(
    method: string,
    path: string,
    options: { body?: unknown; token?: string; query?: Record<string, string | undefined> } = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (this.branchApiKey && path.startsWith('/api/sync/')) {
      headers['x-branch-api-key'] = this.branchApiKey;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.url(path, options.query), {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
    } catch {
      throw new ApiNetworkError();
    }

    let text = '';
    try {
      text = await response.text();
    } catch {
      if (!response.ok) throw new ApiNetworkError('No se pudo leer la respuesta del servidor');
    }

    if (!response.ok) {
      let problem: ApiProblem = {};
      if (text.length > 0) {
        try {
          const parsed: unknown = JSON.parse(text);
          if (parsed && typeof parsed === 'object') problem = parsed as ApiProblem;
        } catch {
          // Non-JSON error body: keep generic sanitized message.
        }
      }
      throw new ApiProblemError(response.status, problem);
    }

    if (response.status === 204 || text.length === 0) return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ApiProblemError(response.status, {
        code: 'INVALID_RESPONSE',
        detail: 'El servidor devolvió una respuesta que no es JSON',
      });
    }
  }

  async login(input: CloudLoginInput): Promise<CloudLoginResponse> {
    const raw = await this.request('POST', '/api/auth/login', { body: input });
    return loginResponseSchema.parse(raw);
  }

  async refresh(refreshToken: string): Promise<CloudRefreshResponse> {
    const raw = await this.request('POST', '/api/auth/refresh', { body: { refreshToken } });
    return refreshResponseSchema.parse(raw);
  }

  async logout(refreshToken: string): Promise<void> {
    await this.request('POST', '/api/auth/logout', { body: { refreshToken } });
  }

  async uploadTickets(
    accessToken: string,
    tickets: readonly SyncedPosTicket[],
  ): Promise<SyncUploadResponse> {
    const body = { tickets: tickets.map((ticket) => syncedPosTicketSchema.parse(ticket)) };
    const raw = await this.request('PUT', '/api/sync/tickets', { token: accessToken, body });
    return uploadResponseSchema.parse(raw) as SyncUploadResponse;
  }

  async patchTickets(
    accessToken: string,
    mutations: readonly PatchSyncedTicketMutation[],
  ): Promise<SyncMutationsResponse> {
    const raw = await this.request('PATCH', '/api/sync/tickets', {
      token: accessToken,
      body: { mutations },
    });
    return mutationsResponseSchema.parse(raw) as SyncMutationsResponse;
  }

  async deleteTickets(
    accessToken: string,
    mutations: readonly DeleteSyncedTicketMutation[],
  ): Promise<SyncMutationsResponse> {
    const raw = await this.request('DELETE', '/api/sync/tickets', {
      token: accessToken,
      body: { mutations },
    });
    return mutationsResponseSchema.parse(raw) as SyncMutationsResponse;
  }

  async listChanges(accessToken: string, query: ChangesQuery = {}): Promise<SyncChangesResponse> {
    const raw = await this.request('GET', '/api/sync/changes', {
      token: accessToken,
      query: {
        since: query.since,
        sinceId: query.sinceId,
        limit: query.limit === undefined ? undefined : String(query.limit),
      },
    });
    return changesResponseSchema.parse(raw) as SyncChangesResponse;
  }
}
