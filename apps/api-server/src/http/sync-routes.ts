import { Router } from 'express';
import {
  parseWithSchema,
  syncUploadBatchSchema,
  type ReconcileSyncedPosTicketUseCase,
  type SyncConflictResolution,
  type TicketStatus,
} from '@urbanti/shared-domain';
import { getAuthContext, requireBearerAuth } from '../auth/middleware';
import type { AccessTokenService } from '../auth/token-service';

export interface SyncRouterDependencies {
  tokenService: AccessTokenService;
  reconcileSyncedTicket: Pick<ReconcileSyncedPosTicketUseCase, 'execute'>;
}

export interface SyncUploadItemResult {
  index: number;
  ticketId: string;
  folio: string;
  replayed: boolean;
  status: TicketStatus;
  seatNumber: number;
  resolutions: SyncConflictResolution[];
}

export interface SyncUploadResponse {
  results: SyncUploadItemResult[];
  summary: { received: number; applied: number; replayed: number };
}

/**
 * Offline mutation upload endpoint. Tickets are processed in order through the
 * domain reconciliation use case, which enforces POS physical priority,
 * reissues QR tokens for reassigned online tickets and records audit entries.
 * Replaying a ticket id is idempotent; if an item fails, earlier committed
 * items remain safe and the client can retry the whole batch.
 */
export function createSyncRouter(deps: SyncRouterDependencies): Router {
  const router = Router();

  router.post('/upload', requireBearerAuth(deps.tokenService), async (req, res) => {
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
  });

  return router;
}
