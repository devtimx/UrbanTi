import { DomainError } from '../errors';
import type { Clock, IdGenerator, TicketSyncCursor, UnitOfWork } from '../ports';
import {
  deleteSyncedTicketInputSchema,
  listTicketChangesInputSchema,
  parseWithSchema,
  patchSyncedTicketInputSchema,
} from '../schemas';
import type {
  DeleteSyncedTicketInput,
  ListTicketChangesInput,
  PatchSyncedTicketInput,
} from '../schemas';
import type { Ticket } from '../types';
import { POS_LOGIN_ROLES } from './auth';
import { assertActiveUserWithRole } from './shared';

export const SYNC_MUTATION_AUDIT_ACTIONS = {
  ticketBoarded: 'sync.ticket_boarded',
  ticketCancelled: 'sync.ticket_cancelled',
} as const;

export interface SyncMutationDeps {
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
}

export interface SyncedTicketMutationResult {
  replayed: boolean;
  ticket: Ticket;
}

/**
 * Ensures optimistic concurrency versions and keyset cursors move forward even
 * when the wall clock resolves to the same millisecond as the previous version.
 */
function nextVersionIso(now: Date, previousUpdatedAt: string): string {
  const previousMs = Date.parse(previousUpdatedAt);
  const candidate = Math.max(now.getTime(), Number.isFinite(previousMs) ? previousMs + 1 : now.getTime());
  return new Date(candidate).toISOString();
}

function assertOwnedByTerminal(ticket: Ticket, terminalId: string): void {
  if (ticket.terminalId !== terminalId) {
    throw new DomainError(
      'SYNC_TERMINAL_MISMATCH',
      'Ticket belongs to a different terminal and cannot be modified from this terminal',
    );
  }
}

/**
 * Marks a ticket as boarded from its originating terminal. Only the terminal
 * that issued the physical ticket may mutate it; another terminal or a stale
 * offline copy receives a deterministic conflict instead of overwriting the
 * server state. Replaying the same boardedAt is idempotent.
 */
export class PatchSyncedTicketUseCase {
  constructor(private readonly deps: SyncMutationDeps) {}

  async execute(rawInput: PatchSyncedTicketInput): Promise<SyncedTicketMutationResult> {
    const input = parseWithSchema(patchSyncedTicketInputSchema, rawInput);

    return this.deps.uow.transaction(async (repos) => {
      const actor = assertActiveUserWithRole(
        await repos.users.findById(input.tenantId, input.actorUserId),
        POS_LOGIN_ROLES,
      );
      const existing = await repos.tickets.findByIdIncludingDeleted(input.tenantId, input.mutation.ticketId);
      if (!existing) throw new DomainError('NOT_FOUND', 'Ticket was not found');
      assertOwnedByTerminal(existing, input.terminalId);

      if (existing.status === 'CANCELLED' || existing.deletedAt !== null) {
        throw new DomainError('TICKET_CANCELLED', 'Cancelled tickets cannot be modified');
      }
      if (existing.boardedAt === input.mutation.boardedAt) {
        return { replayed: true, ticket: existing };
      }
      if (existing.boardedAt !== null || existing.status === 'BOARDED') {
        throw new DomainError('TICKET_ALREADY_BOARDED', 'Ticket has already been boarded');
      }
      if (existing.updatedAt !== input.mutation.baseUpdatedAt) {
        throw new DomainError(
          'SYNC_VERSION_CONFLICT',
          'Ticket was updated on the server after this terminal last synced',
        );
      }

      const now = this.deps.clock.now();
      const updatedAt = nextVersionIso(now, existing.updatedAt);
      const updated: Ticket = {
        ...existing,
        status: 'BOARDED',
        boardedAt: input.mutation.boardedAt,
        updatedAt,
      };
      await repos.tickets.update(input.tenantId, existing.id, {
        status: updated.status,
        boardedAt: updated.boardedAt,
        updatedAt,
      });
      await repos.auditLogs.append({
        id: this.deps.ids.next(),
        tenantId: input.tenantId,
        actorUserId: actor.id,
        action: SYNC_MUTATION_AUDIT_ACTIONS.ticketBoarded,
        entityType: 'ticket',
        entityId: existing.id,
        metadataJson: JSON.stringify({
          ticketId: existing.id,
          tripId: existing.tripId,
          terminalId: input.terminalId,
          boardedAt: input.mutation.boardedAt,
        }),
        createdAt: updatedAt,
      });
      return { replayed: false, ticket: updated };
    });
  }
}

/**
 * Soft-deletes/cancels a physical ticket from its originating terminal.
 * Boarded tickets cannot be cancelled; replays of an already cancelled ticket
 * return the tombstone so offline retries never fail.
 */
export class DeleteSyncedTicketUseCase {
  constructor(private readonly deps: SyncMutationDeps) {}

  async execute(rawInput: DeleteSyncedTicketInput): Promise<SyncedTicketMutationResult> {
    const input = parseWithSchema(deleteSyncedTicketInputSchema, rawInput);

    return this.deps.uow.transaction(async (repos) => {
      const actor = assertActiveUserWithRole(
        await repos.users.findById(input.tenantId, input.actorUserId),
        POS_LOGIN_ROLES,
      );
      const existing = await repos.tickets.findByIdIncludingDeleted(input.tenantId, input.mutation.ticketId);
      if (!existing) throw new DomainError('NOT_FOUND', 'Ticket was not found');
      assertOwnedByTerminal(existing, input.terminalId);

      if (existing.deletedAt !== null || existing.status === 'CANCELLED') {
        return { replayed: true, ticket: existing };
      }
      if (existing.boardedAt !== null || existing.status === 'BOARDED') {
        throw new DomainError('TICKET_ALREADY_BOARDED', 'Boarded tickets cannot be cancelled');
      }
      if (existing.updatedAt !== input.mutation.baseUpdatedAt) {
        throw new DomainError(
          'SYNC_VERSION_CONFLICT',
          'Ticket was updated on the server after this terminal last synced',
        );
      }

      const now = this.deps.clock.now();
      const updatedAt = nextVersionIso(now, existing.updatedAt);
      const updated: Ticket = {
        ...existing,
        status: 'CANCELLED',
        deletedAt: updatedAt,
        updatedAt,
      };
      await repos.tickets.update(input.tenantId, existing.id, {
        status: updated.status,
        deletedAt: updated.deletedAt,
        updatedAt,
      });
      await repos.auditLogs.append({
        id: this.deps.ids.next(),
        tenantId: input.tenantId,
        actorUserId: actor.id,
        action: SYNC_MUTATION_AUDIT_ACTIONS.ticketCancelled,
        entityType: 'ticket',
        entityId: existing.id,
        metadataJson: JSON.stringify({
          ticketId: existing.id,
          tripId: existing.tripId,
          terminalId: input.terminalId,
          folio: existing.folio,
          seatNumber: existing.seatNumber,
        }),
        createdAt: updatedAt,
      });
      return { replayed: false, ticket: updated };
    });
  }
}

export interface TicketChangesPage {
  tickets: Ticket[];
  nextCursor: TicketSyncCursor | null;
  hasMore: boolean;
}

/**
 * Incremental download of tenant tickets ordered by (updated_at, id). Includes
 * cancelled/deleted tombstones so other terminals free the seat locally. The
 * tenant and role come from the signed bearer token and are revalidated
 * against the live user row.
 */
export class ListTicketChangesUseCase {
  constructor(private readonly deps: Pick<SyncMutationDeps, 'uow'>) {}

  async execute(rawInput: ListTicketChangesInput): Promise<TicketChangesPage> {
    const input = parseWithSchema(listTicketChangesInputSchema, rawInput);
    return this.deps.uow.read(async (repos) => {
      assertActiveUserWithRole(
        await repos.users.findById(input.tenantId, input.actorUserId),
        POS_LOGIN_ROLES,
      );
      const rows = await repos.tickets.listUpdatedSince(input.tenantId, input.since, input.limit + 1);
      const hasMore = rows.length > input.limit;
      const tickets = hasMore ? rows.slice(0, input.limit) : rows;
      const last = tickets[tickets.length - 1];
      return {
        tickets,
        hasMore,
        nextCursor: last ? { updatedAt: last.updatedAt, id: last.id } : input.since,
      };
    });
  }
}
