import { and, asc, eq, inArray } from 'drizzle-orm';
import type {
  Clock,
  DeleteSyncedTicketMutation,
  PatchSyncedTicketMutation,
  SyncedPosTicket,
  Ticket,
  TicketSyncCursor,
} from '@urbanti/shared-domain';
import { DomainError } from '@urbanti/shared-domain';
import type { AppDatabase } from '@/db/client';
import { branches, cashShifts, routeStops, tickets, trips, tenants, users } from '@/db/schema/sqlite';
import {
  ApiNetworkError,
  ApiProblemError,
  CloudSessionExpiredError,
  type SyncApiClient,
  type SyncMutationItemResult,
  type SyncUploadResponse,
} from './api-client';
import type { CloudSessionManager } from './cloud-session';
import {
  createEmptySyncState,
  loadSyncState,
  resolveSyncStorage,
  saveSyncState,
  type BlockedUpload,
  type ConflictNotice,
  type PendingMutation,
  type SyncCursor,
  type SyncReceipt,
  type SyncState,
  type SyncStorage,
} from './sync-state';

export type SyncPhase =
  | 'LOCAL_ONLY'
  | 'IDLE'
  | 'SYNCING'
  | 'ONLINE'
  | 'OFFLINE'
  | 'AUTH_REQUIRED'
  | 'ERROR';

type RunOutcome = 'ONLINE' | 'OFFLINE' | 'ERROR' | 'AUTH_REQUIRED' | 'NO_SESSION';

export interface SyncEngineSnapshot {
  phase: SyncPhase;
  tenantId: string;
  terminalId: string;
  hasCloudSession: boolean;
  sessionExpired: boolean;
  pendingUploads: number;
  pendingMutations: number;
  blockedUploads: number;
  conflictNotices: number;
  recentConflictNotices: ConflictNotice[];
  cursor: SyncCursor | null;
  lastSyncedAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
}

export interface SyncRunResult {
  outcome: RunOutcome;
  uploaded: number;
  mutations: number;
  downloaded: number;
}

export interface SyncEngineOptions {
  db: AppDatabase;
  clock: Clock;
  tenantId: string;
  terminalId: string;
  api: SyncApiClient;
  session: CloudSessionManager;
  storage?: SyncStorage | null;
  pollIntervalMs?: number;
}

const UPLOAD_BATCH_SIZE = 25;
const MUTATION_BATCH_SIZE = 25;
const PULL_PAGE_LIMIT = 100;
const MAX_PULL_PAGES = 50;
const MAX_CONFLICT_NOTICES = 50;
const DEFAULT_POLL_INTERVAL_MS = 5_000;

function isDeterministicClientError(error: unknown): error is ApiProblemError {
  if (!(error instanceof ApiProblemError)) return false;
  return error.status === 400 || error.status === 403 || error.status === 404 || error.status === 409 || error.status === 422;
}

function isTransientServerError(error: unknown): boolean {
  if (!(error instanceof ApiProblemError)) return false;
  return error.status === 429 || error.status >= 500;
}

function describeSyncError(error: unknown): string {
  if (error instanceof ApiProblemError) return `${error.code}: ${error.detail}`;
  if (error instanceof CloudSessionExpiredError) return error.message;
  if (error instanceof ApiNetworkError) return error.message;
  return 'No se pudo completar la sincronización';
}

function toSyncedPosTicket(ticket: Ticket): SyncedPosTicket {
  if (ticket.saleChannel !== 'POS_OFFLINE') {
    throw new Error('Only POS_OFFLINE tickets can be uploaded from a terminal');
  }
  return { ...ticket, saleChannel: 'POS_OFFLINE' };
}

function toPatchMutation(mutation: PendingMutation): PatchSyncedTicketMutation {
  if (mutation.kind !== 'BOARDED') throw new Error('Expected BOARDED mutation');
  return {
    ticketId: mutation.ticketId,
    baseUpdatedAt: mutation.baseUpdatedAt,
    boardedAt: mutation.boardedAt,
  };
}

function toDeleteMutation(mutation: PendingMutation): DeleteSyncedTicketMutation {
  if (mutation.kind !== 'CANCELLED') throw new Error('Expected CANCELLED mutation');
  return {
    ticketId: mutation.ticketId,
    baseUpdatedAt: mutation.baseUpdatedAt,
  };
}

interface ConflictResolutionLike {
  ticketId: string;
  resolution: 'REASSIGNED' | 'REQUIRES_REASSIGNMENT';
  previousSeatNumber: number;
  newSeatNumber: number | null;
  creditCents: number;
}

function parseResolution(raw: unknown): ConflictResolutionLike | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.ticketId !== 'string' || value.ticketId.length === 0) return null;
  if (value.resolution !== 'REASSIGNED' && value.resolution !== 'REQUIRES_REASSIGNMENT') return null;
  if (!Number.isFinite(value.previousSeatNumber)) return null;
  const newSeatNumber = value.newSeatNumber === null || value.newSeatNumber === undefined
    ? null
    : Number.isFinite(value.newSeatNumber)
      ? Number(value.newSeatNumber)
      : null;
  const creditCents = Number.isFinite(value.creditCents) ? Number(value.creditCents) : 0;
  return {
    ticketId: value.ticketId,
    resolution: value.resolution,
    previousSeatNumber: Number(value.previousSeatNumber),
    newSeatNumber,
    creditCents,
  };
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function nextLocalTimestamp(nowIso: string, previousIso: string): string {
  const nowMs = Date.parse(nowIso);
  const previousMs = Date.parse(previousIso);
  if (!Number.isFinite(nowMs)) return new Date().toISOString();
  if (!Number.isFinite(previousMs) || nowMs > previousMs) return nowIso;
  return new Date(previousMs + 1).toISOString();
}

/**
 * Offline-first terminal sync engine.
 *
 * - Pushes locally issued POS tickets derived directly from the `tickets`
 *   table (no separate mutable outbox that can drift from truth) in batches,
 *   falling back to single-ticket uploads on deterministic 4xx errors so one
 *   conflicting ticket never blocks the rest of the terminal's sales.
 * - Replays local BOARDED/CANCELLED mutations against the originating terminal
 *   endpoints with optimistic concurrency.
 * - Pulls incremental tenant tickets by keyset cursor and upserts them into
 *   SQLite after verifying required foreign keys, preserving local unsynced
 *   sales and tickets with pending mutations.
 * - Never stores access/refresh tokens; token lifecycle belongs to
 *   `CloudSessionManager`.
 */
export class SyncEngine {
  private readonly db: AppDatabase;
  private readonly clock: Clock;
  private readonly tenantId: string;
  private readonly terminalId: string;
  private readonly api: SyncApiClient;
  private readonly session: CloudSessionManager;
  private readonly storage: SyncStorage;
  private readonly pollIntervalMs: number;

  private state: SyncState;
  private snapshot: SyncEngineSnapshot;
  private listeners = new Set<(snapshot: SyncEngineSnapshot) => void>();
  private inFlight: Promise<SyncRunResult> | null = null;
  private pendingSyncRequest = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private syncing = false;
  private lastOutcome: RunOutcome | null = null;

  constructor(options: SyncEngineOptions) {
    this.db = options.db;
    this.clock = options.clock;
    this.tenantId = options.tenantId;
    this.terminalId = options.terminalId;
    this.api = options.api;
    this.session = options.session;
    this.storage = resolveSyncStorage(options.storage);
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.state = loadSyncState(this.storage, this.tenantId, this.terminalId);
    this.snapshot = this.buildSnapshot(0);
  }

  getSnapshot(): SyncEngineSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (snapshot: SyncEngineSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private persistState(): void {
    saveSyncState(this.storage, this.tenantId, this.terminalId, this.state);
  }

  private buildSnapshot(pendingUploads: number): SyncEngineSnapshot {
    const info = this.session.getInfo();
    const sessionExpired = info.expired || this.session.isExpired();
    const hasCloudSession = info.authenticated;
    let phase: SyncPhase;
    if (this.syncing) phase = 'SYNCING';
    else if (sessionExpired || this.lastOutcome === 'AUTH_REQUIRED') phase = 'AUTH_REQUIRED';
    else if (!hasCloudSession) phase = 'LOCAL_ONLY';
    else if (this.lastOutcome === 'OFFLINE') phase = 'OFFLINE';
    else if (this.lastOutcome === 'ERROR') phase = 'ERROR';
    else if (this.lastOutcome === 'ONLINE') phase = 'ONLINE';
    else phase = 'IDLE';

    return {
      phase,
      tenantId: this.tenantId,
      terminalId: this.terminalId,
      hasCloudSession,
      sessionExpired,
      pendingUploads,
      pendingMutations: this.state.pendingMutations.length,
      blockedUploads: Object.keys(this.state.blockedUploads).length,
      conflictNotices: this.state.conflictNotices.length,
      recentConflictNotices: this.state.conflictNotices.slice(0, 3),
      cursor: this.state.cursor,
      lastSyncedAt: this.state.lastSyncedAt,
      lastAttemptAt: this.state.lastAttemptAt,
      lastError: this.state.lastError,
    };
  }

  private emit(snapshot: SyncEngineSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // A faulty UI listener must never break synchronization.
      }
    }
  }

  private async loadOutbox(): Promise<Ticket[]> {
    const rows = (await this.db
      .select()
      .from(tickets)
      .where(
        and(
          eq(tickets.tenantId, this.tenantId),
          eq(tickets.terminalId, this.terminalId),
          eq(tickets.saleChannel, 'POS_OFFLINE'),
        ),
      )
      .orderBy(asc(tickets.createdAt), asc(tickets.id))) as Ticket[];
    return rows.filter(
      (ticket) => this.state.receipts[ticket.id] === undefined && this.state.blockedUploads[ticket.id] === undefined,
    );
  }

  async refreshSnapshot(): Promise<SyncEngineSnapshot> {
    let pendingUploads = 0;
    try {
      pendingUploads = (await this.loadOutbox()).length;
    } catch {
      pendingUploads = 0;
    }
    const next = this.buildSnapshot(pendingUploads);
    this.emit(next);
    return next;
  }

  private pushNotice(notice: ConflictNotice): void {
    this.state.conflictNotices = [notice, ...this.state.conflictNotices].slice(0, MAX_CONFLICT_NOTICES);
  }

  private noticeId(nowIso: string, ticketId: string, suffix: string): string {
    return `${nowIso}:${ticketId}:${suffix}`;
  }

  async notifySessionChanged(): Promise<void> {
    const info = this.session.getInfo();
    if (!info.authenticated) {
      if (info.expired || this.session.isExpired()) this.lastOutcome = 'AUTH_REQUIRED';
      else if (this.lastOutcome === 'AUTH_REQUIRED') this.lastOutcome = null;
    } else if (this.lastOutcome === 'AUTH_REQUIRED') {
      this.lastOutcome = null;
    }
    await this.refreshSnapshot();
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.syncNow();
    }, this.pollIntervalMs);
    void this.syncNow();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  notifyLocalChange(): Promise<SyncRunResult | null> {
    if (!this.session.getInfo().authenticated) {
      return this.refreshSnapshot().then(() => null);
    }
    return this.syncNow();
  }

  async resetState(): Promise<void> {
    this.state = createEmptySyncState();
    this.lastOutcome = null;
    this.persistState();
    await this.refreshSnapshot();
  }

  async retryBlocked(ticketId?: string): Promise<SyncRunResult | null> {
    if (ticketId === undefined) {
      this.state.blockedUploads = {};
    } else {
      delete this.state.blockedUploads[ticketId];
    }
    this.persistState();
    await this.refreshSnapshot();
    if (!this.session.getInfo().authenticated) return null;
    return this.syncNow();
  }

  async queueBoarded(ticketId: string, boardedAt?: string): Promise<void> {
    const ticket = await this.findLocalTicket(ticketId);
    if (!ticket) throw new DomainError('NOT_FOUND', 'Ticket was not found');
    if (ticket.status === 'CANCELLED' || ticket.deletedAt !== null) {
      throw new DomainError('TICKET_CANCELLED', 'Cancelled tickets cannot be boarded');
    }
    const existing = this.state.pendingMutations.find((mutation) => mutation.ticketId === ticketId);
    if (existing) {
      if (existing.kind === 'BOARDED') return;
      throw new DomainError('VALIDATION_ERROR', 'Ticket already has a pending sync mutation');
    }

    const nowIso = this.clock.now().toISOString();
    const boarded = boardedAt ?? nowIso;
    const localUpdatedAt = nextLocalTimestamp(nowIso, ticket.updatedAt);
    const hasReceipt = this.state.receipts[ticketId] !== undefined;

    await this.db
      .update(tickets)
      .set({ status: 'BOARDED', boardedAt: boarded, updatedAt: localUpdatedAt })
      .where(and(eq(tickets.tenantId, this.tenantId), eq(tickets.id, ticketId)));

    if (hasReceipt) {
      this.state.pendingMutations.push({
        kind: 'BOARDED',
        ticketId,
        baseUpdatedAt: ticket.updatedAt,
        boardedAt: boarded,
        queuedAt: nowIso,
      });
      this.persistState();
    }
    await this.refreshSnapshot();
  }

  async queueCancelled(ticketId: string): Promise<void> {
    const ticket = await this.findLocalTicket(ticketId);
    if (!ticket) throw new DomainError('NOT_FOUND', 'Ticket was not found');
    if (ticket.status === 'BOARDED' || ticket.boardedAt !== null) {
      throw new DomainError('TICKET_ALREADY_BOARDED', 'Boarded tickets cannot be cancelled');
    }
    const existing = this.state.pendingMutations.find((mutation) => mutation.ticketId === ticketId);
    if (existing) {
      if (existing.kind === 'CANCELLED') return;
      throw new DomainError('VALIDATION_ERROR', 'Ticket already has a pending sync mutation');
    }

    const nowIso = this.clock.now().toISOString();
    const localUpdatedAt = nextLocalTimestamp(nowIso, ticket.updatedAt);
    const hasReceipt = this.state.receipts[ticketId] !== undefined;

    await this.db
      .update(tickets)
      .set({ status: 'CANCELLED', deletedAt: localUpdatedAt, updatedAt: localUpdatedAt })
      .where(and(eq(tickets.tenantId, this.tenantId), eq(tickets.id, ticketId)));

    if (hasReceipt) {
      this.state.pendingMutations.push({
        kind: 'CANCELLED',
        ticketId,
        baseUpdatedAt: ticket.updatedAt,
        queuedAt: nowIso,
      });
      this.persistState();
    }
    await this.refreshSnapshot();
  }

  private async findLocalTicket(ticketId: string): Promise<Ticket | null> {
    const rows = await this.db
      .select()
      .from(tickets)
      .where(and(eq(tickets.tenantId, this.tenantId), eq(tickets.id, ticketId)))
      .limit(1);
    return (rows[0] as Ticket | undefined) ?? null;
  }

  syncNow(): Promise<SyncRunResult> {
    if (this.inFlight) {
      this.pendingSyncRequest = true;
      return this.inFlight;
    }
    const task = (async () => {
      let result: SyncRunResult;
      do {
        this.pendingSyncRequest = false;
        result = await this.runSyncOnce();
      } while (this.pendingSyncRequest && result.outcome === 'ONLINE');
      return result;
    })();
    this.inFlight = task;
    void task.finally(() => {
      this.inFlight = null;
    });
    return task;
  }

  private async resolveEndpoint(): Promise<void> {
    const rows = await this.db
      .select({ syncEndpointUrl: tenants.syncEndpointUrl })
      .from(tenants)
      .where(eq(tenants.id, this.tenantId))
      .limit(1);
    const endpoint = rows[0]?.syncEndpointUrl ?? null;
    if (endpoint && endpoint.trim().length > 0) {
      this.api.setBaseUrl(endpoint.trim());
    }
  }

  private async runSyncOnce(): Promise<SyncRunResult> {
    const nowIso = this.clock.now().toISOString();
    this.state.lastAttemptAt = nowIso;
    this.persistState();

    const info = this.session.getInfo();
    if (!info.authenticated) {
      this.lastOutcome = info.expired || this.session.isExpired() ? 'AUTH_REQUIRED' : null;
      this.persistState();
      await this.refreshSnapshot();
      return {
        outcome: this.lastOutcome ?? 'NO_SESSION',
        uploaded: 0,
        mutations: 0,
        downloaded: 0,
      };
    }

    this.syncing = true;
    await this.refreshSnapshot();

    let uploaded = 0;
    let mutations = 0;
    let downloaded = 0;
    try {
      await this.resolveEndpoint();
      await this.session.getAccessToken();

      uploaded = await this.flushUploads(nowIso);
      mutations = await this.flushMutations(nowIso);
      downloaded = await this.pullChanges();

      this.state.lastSyncedAt = this.clock.now().toISOString();
      this.state.lastError = null;
      this.lastOutcome = 'ONLINE';
      this.persistState();
      await this.markLastSeen(this.clock.now().toISOString());
      this.syncing = false;
      await this.refreshSnapshot();
      return { outcome: 'ONLINE', uploaded, mutations, downloaded };
    } catch (error) {
      this.state.lastError = describeSyncError(error);
      if (error instanceof CloudSessionExpiredError) {
        this.lastOutcome = 'AUTH_REQUIRED';
      } else if (error instanceof ApiNetworkError || isTransientServerError(error)) {
        this.lastOutcome = 'OFFLINE';
      } else if (error instanceof ApiProblemError && error.status === 401) {
        this.session.expireIfAuthFailure(error);
        this.lastOutcome = 'AUTH_REQUIRED';
      } else {
        this.lastOutcome = 'ERROR';
      }
      this.persistState();
      this.syncing = false;
      await this.refreshSnapshot();
      return {
        outcome: this.lastOutcome,
        uploaded,
        mutations,
        downloaded,
      };
    }
  }

  private async getValidToken(): Promise<string | null> {
    const token = await this.session.getAccessToken();
    return token;
  }

  /**
   * Runs an authenticated API call, refreshing exactly once when the server
   * reports an invalid/expired access token. A second 401 expires the session.
   */
  private async withToken<T>(request: (token: string) => Promise<T>): Promise<T> {
    const token = await this.getValidToken();
    if (!token) throw new CloudSessionExpiredError();
    try {
      return await request(token);
    } catch (error) {
      if (error instanceof ApiProblemError && error.status === 401 && error.code === 'AUTH_TOKEN_INVALID') {
        const refreshed = await this.session.refreshAccessToken();
        try {
          return await request(refreshed);
        } catch (retryError) {
          if (retryError instanceof ApiProblemError && retryError.status === 401 && retryError.code === 'AUTH_TOKEN_INVALID') {
            this.session.expireIfAuthFailure(retryError);
          }
          throw retryError;
        }
      }
      throw error;
    }
  }

  private async applyUploadResponse(chunk: readonly Ticket[], response: SyncUploadResponse, nowIso: string): Promise<void> {
    const byIndex = new Map<number, Ticket>();
    chunk.forEach((ticket, index) => byIndex.set(index, ticket));

    for (const result of response.results) {
      const ticket = byIndex.get(result.index);
      const ticketId = ticket?.id ?? result.ticketId;
      const receipt: SyncReceipt = {
        ticketId,
        folio: result.folio,
        replayed: result.replayed,
        status: result.status,
        seatNumber: result.seatNumber,
        updatedAt: result.updatedAt,
        syncedAt: nowIso,
      };
      this.state.receipts[ticketId] = receipt;

      await this.db
        .update(tickets)
        .set({
          status: result.status,
          seatNumber: result.seatNumber,
          updatedAt: result.updatedAt,
        })
        .where(and(eq(tickets.tenantId, this.tenantId), eq(tickets.id, ticketId)));

      for (const rawResolution of result.resolutions) {
        const resolution = parseResolution(rawResolution);
        if (!resolution) continue;
        const message =
          resolution.resolution === 'REASSIGNED'
            ? `El boleto en línea ${resolution.ticketId} fue reasignado del asiento ${resolution.previousSeatNumber} al ${resolution.newSeatNumber ?? '?'} por prioridad de taquilla.`
            : `El boleto en línea ${resolution.ticketId} requiere reasignación (crédito ${resolution.creditCents} centavos).`;
        this.pushNotice({
          id: this.noticeId(nowIso, ticketId, resolution.ticketId),
          kind: resolution.resolution,
          ticketId: resolution.ticketId,
          relatedTicketId: ticketId,
          message,
          at: nowIso,
        });
      }
    }
    this.persistState();
  }

  private blockUpload(ticket: Ticket, error: ApiProblemError, nowIso: string): void {
    const blocked: BlockedUpload = {
      ticketId: ticket.id,
      folio: ticket.folio,
      code: error.code,
      detail: error.detail,
      httpStatus: error.status,
      at: nowIso,
    };
    this.state.blockedUploads[ticket.id] = blocked;
    this.pushNotice({
      id: this.noticeId(nowIso, ticket.id, 'UPLOAD_BLOCKED'),
      kind: 'UPLOAD_BLOCKED',
      ticketId: ticket.id,
      relatedTicketId: null,
      message: `No se pudo subir el boleto ${ticket.folio}: ${error.code}. ${error.detail}`,
      at: nowIso,
    });
    this.persistState();
  }

  private async flushUploads(nowIso: string): Promise<number> {
    const outbox = await this.loadOutbox();
    if (outbox.length === 0) return 0;
    let uploaded = 0;

    for (const chunk of chunkArray(outbox, UPLOAD_BATCH_SIZE)) {
      try {
        const response = await this.withToken((token) =>
          this.api.uploadTickets(token, chunk.map(toSyncedPosTicket)),
        );
        await this.applyUploadResponse(chunk, response, nowIso);
        uploaded += response.results.length;
      } catch (error) {
        if (!isDeterministicClientError(error)) throw error;
        if (chunk.length > 1) {
          for (const ticket of chunk) {
            try {
              const response = await this.withToken((token) =>
                this.api.uploadTickets(token, [toSyncedPosTicket(ticket)]),
              );
              await this.applyUploadResponse([ticket], response, nowIso);
              uploaded += response.results.length;
            } catch (singleError) {
              if (!isDeterministicClientError(singleError)) throw singleError;
              this.blockUpload(ticket, singleError, nowIso);
            }
          }
        } else {
          const only = chunk[0]!;
          this.blockUpload(only, error, nowIso);
        }
      }
    }
    return uploaded;
  }

  private async applyMutationResults(
    results: readonly SyncMutationItemResult[],
    nowIso: string,
  ): Promise<number> {
    const succeededIds = new Set<string>();
    for (const result of results) {
      succeededIds.add(result.ticketId);
      await this.db
        .update(tickets)
        .set({
          status: result.status,
          boardedAt: result.boardedAt,
          deletedAt: result.deletedAt,
          updatedAt: result.updatedAt,
        })
        .where(and(eq(tickets.tenantId, this.tenantId), eq(tickets.id, result.ticketId)));
      const receipt = this.state.receipts[result.ticketId];
      if (receipt) {
        this.state.receipts[result.ticketId] = {
          ...receipt,
          status: result.status,
          updatedAt: result.updatedAt,
          syncedAt: nowIso,
        };
      }
    }
    if (succeededIds.size > 0) {
      this.state.pendingMutations = this.state.pendingMutations.filter(
        (mutation) => !succeededIds.has(mutation.ticketId),
      );
    }
    this.persistState();
    return results.length;
  }

  private rejectMutation(mutation: PendingMutation, error: ApiProblemError, nowIso: string): void {
    this.state.pendingMutations = this.state.pendingMutations.filter(
      (candidate) => !(candidate.ticketId === mutation.ticketId && candidate.kind === mutation.kind),
    );
    this.pushNotice({
      id: this.noticeId(nowIso, mutation.ticketId, `MUTATION_${mutation.kind}`),
      kind: 'MUTATION_REJECTED',
      ticketId: mutation.ticketId,
      relatedTicketId: null,
      message: `No se pudo sincronizar la mutación ${mutation.kind}: ${error.code}. ${error.detail}`,
      at: nowIso,
    });
    this.persistState();
  }

  private async flushMutations(nowIso: string): Promise<number> {
    let applied = 0;
    for (const kind of ['BOARDED', 'CANCELLED'] as const) {
      const pending = this.state.pendingMutations.filter((mutation) => mutation.kind === kind);
      if (pending.length === 0) continue;

      for (const chunk of chunkArray(pending, MUTATION_BATCH_SIZE)) {
        try {
          const response =
            kind === 'BOARDED'
              ? await this.withToken((token) =>
                  this.api.patchTickets(token, chunk.map(toPatchMutation)),
                )
              : await this.withToken((token) =>
                  this.api.deleteTickets(token, chunk.map(toDeleteMutation)),
                );
          applied += await this.applyMutationResults(response.results, nowIso);
        } catch (error) {
          if (!isDeterministicClientError(error)) throw error;
          if (chunk.length > 1) {
            for (const mutation of chunk) {
              try {
                const response =
                  kind === 'BOARDED'
                    ? await this.withToken((token) =>
                        this.api.patchTickets(token, [toPatchMutation(mutation)]),
                      )
                    : await this.withToken((token) =>
                        this.api.deleteTickets(token, [toDeleteMutation(mutation)]),
                      );
                applied += await this.applyMutationResults(response.results, nowIso);
              } catch (singleError) {
                if (!isDeterministicClientError(singleError)) throw singleError;
                this.rejectMutation(mutation, singleError, nowIso);
              }
            }
          } else {
            this.rejectMutation(chunk[0]!, error, nowIso);
          }
        }
      }
    }
    return applied;
  }

  private async pruneReferences(remote: readonly Ticket[]): Promise<Set<string>> {
    const skipped = new Set<string>();
    if (remote.length === 0) return skipped;
    const tripIds = [...new Set(remote.map((ticket) => ticket.tripId))];
    const stopIds = [
      ...new Set(remote.flatMap((ticket) => [ticket.originStopId, ticket.destinationStopId])),
    ];
    const tripRows = await this.db.select({ id: trips.id }).from(trips).where(inArray(trips.id, tripIds));
    const stopRows = await this.db.select({ id: routeStops.id }).from(routeStops).where(inArray(routeStops.id, stopIds));
    const tripSet = new Set(tripRows.map((row) => row.id));
    const stopSet = new Set(stopRows.map((row) => row.id));
    for (const ticket of remote) {
      if (!tripSet.has(ticket.tripId) || !stopSet.has(ticket.originStopId) || !stopSet.has(ticket.destinationStopId)) {
        skipped.add(ticket.id);
      }
    }
    return skipped;
  }

  private async applyRemoteTickets(remote: readonly Ticket[]): Promise<number> {
    if (remote.length === 0) return 0;
    const skippedRequired = await this.pruneReferences(remote);
    const candidates = remote.filter((ticket) => !skippedRequired.has(ticket.id));
    if (candidates.length === 0) return 0;

    const tenantTicketIds = candidates.filter((ticket) => ticket.tenantId === this.tenantId).map((ticket) => ticket.id);
    if (tenantTicketIds.length === 0) return 0;

    const branchIds = [...new Set(candidates.map((ticket) => ticket.branchId).filter((id): id is string => id !== null))];
    const shiftIds = [...new Set(candidates.map((ticket) => ticket.cashShiftId).filter((id): id is string => id !== null))];
    const userIds = [...new Set(candidates.map((ticket) => ticket.createdByUserId).filter((id): id is string => id !== null))];

    const [existingRows, branchRows, shiftRows, userRows] = await Promise.all([
      this.db.select().from(tickets).where(inArray(tickets.id, tenantTicketIds)),
      branchIds.length > 0
        ? this.db.select({ id: branches.id }).from(branches).where(inArray(branches.id, branchIds))
        : Promise.resolve([] as Array<{ id: string }>),
      shiftIds.length > 0
        ? this.db.select({ id: cashShifts.id }).from(cashShifts).where(inArray(cashShifts.id, shiftIds))
        : Promise.resolve([] as Array<{ id: string }>),
      userIds.length > 0
        ? this.db.select({ id: users.id }).from(users).where(inArray(users.id, userIds))
        : Promise.resolve([] as Array<{ id: string }>),
    ]);

    const existingById = new Map((existingRows as Ticket[]).map((ticket) => [ticket.id, ticket]));
    const branchSet = new Set(branchRows.map((row) => row.id));
    const shiftSet = new Set(shiftRows.map((row) => row.id));
    const userSet = new Set(userRows.map((row) => row.id));
    const pendingIds = new Set(this.state.pendingMutations.map((mutation) => mutation.ticketId));

    let applied = 0;
    for (const ticket of candidates) {
      if (ticket.tenantId !== this.tenantId) continue;
      if (pendingIds.has(ticket.id)) continue;

      const local = existingById.get(ticket.id);
      if (!local && existingById.has(ticket.id)) continue;
      if (local && local.saleChannel === 'POS_OFFLINE' && local.terminalId === this.terminalId) {
        const hasReceipt = this.state.receipts[local.id] !== undefined;
        if (!hasReceipt) continue; // Never overwrite an unsynced local sale.
      }

      const sanitized: Ticket = {
        ...ticket,
        branchId: ticket.branchId !== null && branchSet.has(ticket.branchId) ? ticket.branchId : null,
        cashShiftId: ticket.cashShiftId !== null && shiftSet.has(ticket.cashShiftId) ? ticket.cashShiftId : null,
        createdByUserId:
          ticket.createdByUserId !== null && userSet.has(ticket.createdByUserId) ? ticket.createdByUserId : null,
      };

      const values = {
        id: sanitized.id,
        tenantId: sanitized.tenantId,
        tripId: sanitized.tripId,
        branchId: sanitized.branchId,
        saleGroupId: sanitized.saleGroupId,
        saleIdempotencyKey: sanitized.saleIdempotencyKey,
        cashShiftId: sanitized.cashShiftId,
        folio: sanitized.folio,
        seatNumber: sanitized.seatNumber,
        originStopId: sanitized.originStopId,
        destinationStopId: sanitized.destinationStopId,
        passengerName: sanitized.passengerName,
        passengerPhone: sanitized.passengerPhone,
        passengerType: sanitized.passengerType,
        priceCents: sanitized.priceCents,
        taxRateBps: sanitized.taxRateBps,
        taxCents: sanitized.taxCents,
        paymentMethod: sanitized.paymentMethod,
        paymentStatus: sanitized.paymentStatus,
        saleChannel: sanitized.saleChannel,
        status: sanitized.status,
        conflictFlag: sanitized.conflictFlag,
        qrToken: sanitized.qrToken,
        boardedAt: sanitized.boardedAt,
        terminalId: sanitized.terminalId,
        createdByUserId: sanitized.createdByUserId,
        createdAt: sanitized.createdAt,
        updatedAt: sanitized.updatedAt,
        deletedAt: sanitized.deletedAt,
      };

      try {
        if (local) {
          await this.db
            .update(tickets)
            .set(values)
            .where(and(eq(tickets.tenantId, this.tenantId), eq(tickets.id, sanitized.id)));
        } else {
          await this.db.insert(tickets).values(values);
        }
        applied += 1;
      } catch {
        // A unique constraint or dangling reference on a remote row must not
        // stop the rest of the page from being applied; the cursor still advances.
      }
    }
    return applied;
  }

  private async pullChanges(): Promise<number> {
    let downloaded = 0;
    let pages = 0;
    while (pages < MAX_PULL_PAGES) {
      const cursor = this.state.cursor;
      const page = await this.withToken((token) =>
        this.api.listChanges(token, {
          since: cursor?.updatedAt,
          sinceId: cursor?.id,
          limit: PULL_PAGE_LIMIT,
        }),
      );
      downloaded += await this.applyRemoteTickets(page.tickets);

      const previousCursorKey = cursor ? `${cursor.updatedAt}|${cursor.id}` : null;
      const nextCursorKey = page.nextCursor ? `${page.nextCursor.updatedAt}|${page.nextCursor.id}` : null;
      if (page.nextCursor) this.state.cursor = page.nextCursor;
      this.persistState();

      pages += 1;
      if (!page.hasMore) break;
      if (!page.nextCursor || nextCursorKey === previousCursorKey) break;
    }
    return downloaded;
  }

  private async markLastSeen(nowIso: string): Promise<void> {
    try {
      await this.db
        .update(branches)
        .set({ lastSeenAt: nowIso, updatedAt: nowIso })
        .where(and(eq(branches.tenantId, this.tenantId), eq(branches.code, this.terminalId)));
    } catch {
      // Branch heartbeat is advisory; the sync itself already succeeded.
    }
  }
}
