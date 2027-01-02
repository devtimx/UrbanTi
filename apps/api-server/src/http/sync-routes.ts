import { Router, type Request, type Response } from 'express';
import {
  deleteSyncedTicketBatchSchema,
  parseWithSchema,
  patchSyncedTicketBatchSchema,
  syncChangesQuerySchema,
  syncUploadBatchSchema,
  type DeleteSyncedTicketUseCase,
  type ListTicketChangesUseCase,
  type PatchSyncedTicketUseCase,
  type ReconcileSyncedPosTicketUseCase,
  type SyncConflictResolution,
  type TicketStatus,
} from '@urbanti/shared-domain';
import { getAuthContext, requireBearerAuth, requireBranchApiKey } from '../auth/middleware';
import type { AccessTokenService } from '../auth/token-service';

export interface SyncRouterDependencies {
  tokenService: AccessTokenService;
  reconcileSyncedTicket: Pick<ReconcileSyncedPosTicketUseCase, 'execute'>;
  patchSyncedTicket: Pick<PatchSyncedTicketUseCase, 'execute'>;
  deleteSyncedTicket: Pick<DeleteSyncedTicketUseCase, 'execute'>;
  listTicketChanges: Pick<ListTicketChangesUseCase, 'execute'>;
  /** Optional per-terminal API keys; empty disables the extra sync factor. */
  branchApiKeys?: Readonly<Record<string, string>>;
}

export interface SyncUploadItemResult {
  index: number;
  ticketId: string;
  folio: string;
  replayed: boolean;
  status: TicketStatus;
  seatNumber: number;
  updatedAt: string;
  resolutions: SyncConflictResolution[];
}

export interface SyncUploadResponse {
  results: SyncUploadItemResult[];
  summary: { received: number; applied: number; replayed: number };
}

export interface SyncMutationItemResult {
  index: number;
  ticketId: string;
  folio: string;
  replayed: boolean;
  status: TicketStatus;
  seatNumber: number;
  boardedAt: string | null;
  deletedAt: string | null;
  updatedAt: string;
}

export interface SyncMutationsResponse {
  results: SyncMutationItemResult[];
  summary: { received: number; applied: number; replayed: number };
}

/**
 * Offline mutation endpoints.
 *
 * - `PUT /tickets` (alias `POST /upload`) receives tickets sold offline and
 *   reconciles them in order through the domain use case, enforcing POS
 *   physical priority, reissuing QR tokens for reassigned online tickets and
 *   recording audit entries. Replaying a ticket id is idempotent.
 * - `PATCH /tickets` marks tickets as boarded; `DELETE /tickets` soft-deletes
 *   them as CANCELLED tombstones. Both require the originating terminal and
 *   optimistic concurrency (`baseUpdatedAt`).
 * - `GET /changes` returns a keyset page of tenant tickets (including deleted
 *   tombstones) ordered by `(updatedAt, id)`.
 *
 * Tenant, actor and terminal are derived from the signed bearer token, never
 * from request payloads.
 */
export function createSyncRouter(deps: SyncRouterDependencies): Router {
  const router = Router();
  const authenticate = requireBearerAuth(deps.tokenService);
  const requireApiKey = requireBranchApiKey(deps.branchApiKeys ?? {});

  async function handleUpload(req: Request, res: Response): Promise<void> {
    const auth = getAuthContext(res);
    const batch = parseWithSchema(syncUploadBatchSchema, req.body);

    const results: SyncUploadItemResult[] = [];
    for (const [index, ticket] of batch.tickets.entries()) {
      const outcome = await deps.reconcileSyncedTicket.execute({
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        terminalId: auth.terminalId,
        ticket,
      });
      results.push({
        index,
        ticketId: outcome.ticket.id,
        folio: outcome.ticket.folio,
        replayed: outcome.replayed,
        status: outcome.ticket.status,
        seatNumber: outcome.ticket.seatNumber,
        updatedAt: outcome.ticket.updatedAt,
        resolutions: outcome.resolutions,
      });
    }

    const replayed = results.filter((item) => item.replayed).length;
    const response: SyncUploadResponse = {
      results,
      summary: {
        received: batch.tickets.length,
        applied: results.length - replayed,
        replayed,
      },
    };
    res.status(200).json(response);
  }

  router.post('/upload', authenticate, requireApiKey, handleUpload);
  router.put('/tickets', authenticate, requireApiKey, handleUpload);

  router.patch('/tickets', authenticate, requireApiKey, async (req, res) => {
    const auth = getAuthContext(res);
    const batch = parseWithSchema(patchSyncedTicketBatchSchema, req.body);

    const results: SyncMutationItemResult[] = [];
    for (const [index, mutation] of batch.mutations.entries()) {
      const outcome = await deps.patchSyncedTicket.execute({
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        terminalId: auth.terminalId,
        mutation,
      });
      results.push({
        index,
        ticketId: outcome.ticket.id,
        folio: outcome.ticket.folio,
        replayed: outcome.replayed,
        status: outcome.ticket.status,
        seatNumber: outcome.ticket.seatNumber,
        boardedAt: outcome.ticket.boardedAt,
        deletedAt: outcome.ticket.deletedAt,
        updatedAt: outcome.ticket.updatedAt,
      });
    }

    const replayed = results.filter((item) => item.replayed).length;
    const response: SyncMutationsResponse = {
      results,
      summary: { received: batch.mutations.length, applied: results.length - replayed, replayed },
    };
    res.status(200).json(response);
  });

  router.delete('/tickets', authenticate, requireApiKey, async (req, res) => {
    const auth = getAuthContext(res);
    const batch = parseWithSchema(deleteSyncedTicketBatchSchema, req.body);

    const results: SyncMutationItemResult[] = [];
    for (const [index, mutation] of batch.mutations.entries()) {
      const outcome = await deps.deleteSyncedTicket.execute({
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        terminalId: auth.terminalId,
        mutation,
      });
      results.push({
        index,
        ticketId: outcome.ticket.id,
        folio: outcome.ticket.folio,
        replayed: outcome.replayed,
        status: outcome.ticket.status,
        seatNumber: outcome.ticket.seatNumber,
        boardedAt: outcome.ticket.boardedAt,
        deletedAt: outcome.ticket.deletedAt,
        updatedAt: outcome.ticket.updatedAt,
      });
    }

    const replayed = results.filter((item) => item.replayed).length;
    const response: SyncMutationsResponse = {
      results,
      summary: { received: batch.mutations.length, applied: results.length - replayed, replayed },
    };
    res.status(200).json(response);
  });

  router.get('/changes', authenticate, requireApiKey, async (req, res) => {
    const auth = getAuthContext(res);
    const query = parseWithSchema(syncChangesQuerySchema, req.query);
    const since =
      query.since !== undefined && query.sinceId !== undefined
        ? { updatedAt: query.since, id: query.sinceId }
        : null;
    const page = await deps.listTicketChanges.execute({
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      since,
      limit: query.limit,
    });
    res.status(200).json(page);
  });

  return router;
}
