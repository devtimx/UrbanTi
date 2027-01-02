import { resolvePosSyncConflict, type ConflictResolutionKind } from '../conflict-resolution';
import { DomainError } from '../errors';
import type { Clock, DomainEvent, EventBus, IdGenerator, UnitOfWork } from '../ports';
import { issueTicketQrToken, type QrTokenSigner } from '../qr';
import {
  parseWithSchema,
  reconcileSyncedPosTicketInputSchema,
  type ReconcileSyncedPosTicketInput,
} from '../schemas';
import { orderStopsByStopOrder } from '../segment';
import type { DomainEvent as DomainEventType } from '../ports';
import type { Ticket } from '../types';
import { POS_LOGIN_ROLES } from './auth';
import { assertActiveUserWithRole, publishAfterCommit } from './shared';

export const SYNC_CONFLICT_AUDIT_ACTIONS = {
  reassigned: 'sync.conflict_reassigned',
  requiresReassignment: 'sync.conflict_requires_reassignment',
} as const;

export interface SyncConflictDeps {
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  qrSigner: QrTokenSigner;
  events?: EventBus;
}

export interface SyncConflictResolution {
  ticketId: string;
  resolution: ConflictResolutionKind;
  previousSeatNumber: number;
  newSeatNumber: number | null;
  creditCents: number;
}

export interface ReconcileSyncedPosTicketResult {
  /** True when the same ticket id was already synced (idempotent replay). */
  replayed: boolean;
  ticket: Ticket;
  resolutions: SyncConflictResolution[];
}

interface PreparedReconciliation extends ReconcileSyncedPosTicketResult {
  pendingEvents: DomainEventType[];
}

/**
 * Receives an offline POS ticket during cloud sync. The physical ticket is
 * always accepted; overlapping online reservations are atomically reassigned
 * or flagged `REQUIRES_REASSIGNMENT` with audit entries and domain events.
 *
 * Replaying the same ticket id is idempotent and never creates duplicates.
 */
export class ReconcileSyncedPosTicketUseCase {
  constructor(private readonly deps: SyncConflictDeps) {}

  async execute(rawInput: ReconcileSyncedPosTicketInput): Promise<ReconcileSyncedPosTicketResult> {
    const input = parseWithSchema(reconcileSyncedPosTicketInputSchema, rawInput);
    let pendingEvents: DomainEvent[] = [];

    const result = await this.deps.uow.transaction<PreparedReconciliation>(async (repos) => {
      const actor = assertActiveUserWithRole(
        await repos.users.findById(input.tenantId, input.actorUserId),
        POS_LOGIN_ROLES,
      );

      const existingTicket = await repos.tickets.findById(input.tenantId, input.ticket.id);
      if (existingTicket) {
        return { replayed: true, ticket: existingTicket, resolutions: [], pendingEvents: [] };
      }

      const trip = await repos.trips.findById(input.tenantId, input.ticket.tripId);
      if (!trip) throw new DomainError('TRIP_NOT_FOUND', 'Trip was not found');

      const stops = orderStopsByStopOrder(await repos.routes.findStopsByRoute(input.tenantId, trip.routeId));
      if (stops.length < 2) {
        throw new DomainError('INVALID_SEGMENT', 'Trip route does not have enough stops');
      }
      const vehicle = await repos.vehicles.findById(input.tenantId, trip.vehicleId);
      if (!vehicle) throw new DomainError('VEHICLE_NOT_FOUND', 'Vehicle was not found');

      const existingTickets = await repos.tickets.listByTrip(input.tenantId, trip.id);
      const incomingTicket: Ticket = {
        ...input.ticket,
        tenantId: input.tenantId,
        terminalId: input.terminalId,
        branchId: input.ticket.branchId ?? null,
        conflictFlag: input.ticket.conflictFlag ?? false,
      };
      const plan = resolvePosSyncConflict({
        incomingTicket,
        existingTickets,
        stopIds: stops.map((stop) => stop.id),
        totalSeats: vehicle.totalSeats,
      });

      const nowIso = this.deps.clock.now().toISOString();
      const existingById = new Map(existingTickets.map((ticket) => [ticket.id, ticket]));
      const resolutions: SyncConflictResolution[] = [];
      const events: DomainEvent[] = [];
      const actionTicketIds = new Set(plan.actions.map((action) => action.ticketId));

      for (const action of plan.actions) {
        const affected = existingById.get(action.ticketId);
        if (!affected) {
          throw new DomainError('NOT_FOUND', 'Conflicting online ticket was not found during sync');
        }

        if (action.resolution === 'REASSIGNED') {
          const newSeatNumber = action.newSeatNumber;
          if (newSeatNumber === null) {
            throw new DomainError('VALIDATION_ERROR', 'Reassigned ticket is missing its new seat');
          }
          const qrToken = await issueTicketQrToken(
            {
              v: 1,
              tid: input.tenantId,
              tk: affected.id,
              tr: affected.tripId,
              sn: newSeatNumber,
              os: affected.originStopId,
              ds: affected.destinationStopId,
              folio: affected.folio,
              iat: nowIso,
            },
            this.deps.qrSigner,
          );
          await repos.tickets.update(input.tenantId, affected.id, {
            seatNumber: newSeatNumber,
            qrToken,
            conflictFlag: true,
            updatedAt: nowIso,
          });
          await repos.auditLogs.append({
            id: this.deps.ids.next(),
            tenantId: input.tenantId,
            actorUserId: actor.id,
            action: SYNC_CONFLICT_AUDIT_ACTIONS.reassigned,
            entityType: 'ticket',
            entityId: affected.id,
            metadataJson: JSON.stringify({
              physicalTicketId: incomingTicket.id,
              physicalFolio: incomingTicket.folio,
              tripId: trip.id,
              terminalId: input.terminalId,
              previousSeatNumber: action.previousSeatNumber,
              newSeatNumber,
            }),
            createdAt: nowIso,
          });
        } else {
          await repos.tickets.update(input.tenantId, affected.id, {
            status: 'REQUIRES_REASSIGNMENT',
            conflictFlag: true,
            updatedAt: nowIso,
          });
          await repos.auditLogs.append({
            id: this.deps.ids.next(),
            tenantId: input.tenantId,
            actorUserId: actor.id,
            action: SYNC_CONFLICT_AUDIT_ACTIONS.requiresReassignment,
            entityType: 'ticket',
            entityId: affected.id,
            metadataJson: JSON.stringify({
              physicalTicketId: incomingTicket.id,
              physicalFolio: incomingTicket.folio,
              tripId: trip.id,
              terminalId: input.terminalId,
              previousSeatNumber: action.previousSeatNumber,
              creditCents: action.creditCents,
            }),
            createdAt: nowIso,
          });
        }

        resolutions.push({
          ticketId: affected.id,
          resolution: action.resolution,
          previousSeatNumber: action.previousSeatNumber,
          newSeatNumber: action.newSeatNumber,
          creditCents: action.creditCents,
        });
        events.push({
          type: 'ticket.conflict_resolved',
          occurredAt: nowIso,
          tenantId: input.tenantId,
          tripId: trip.id,
          physicalTicketId: incomingTicket.id,
          affectedTicketId: affected.id,
          resolution: action.resolution,
          previousSeatNumber: action.previousSeatNumber,
          newSeatNumber: action.newSeatNumber,
          creditCents: action.creditCents,
        });
      }

      // An existing physical ticket that keeps its seat in a POS-POS conflict
      // still carries the conflict flag; bump updatedAt so incremental sync
      // propagates the alert to every terminal.
      for (const flaggedId of plan.conflictFlagIds ?? []) {
        if (flaggedId === incomingTicket.id || actionTicketIds.has(flaggedId)) continue;
        const flagged = existingById.get(flaggedId);
        if (!flagged) {
          throw new DomainError('NOT_FOUND', 'Conflicting ticket was not found during sync');
        }
        await repos.tickets.update(input.tenantId, flagged.id, {
          conflictFlag: true,
          updatedAt: nowIso,
        });
      }

      let storedIncoming: Ticket = {
        ...incomingTicket,
        conflictFlag: incomingTicket.conflictFlag || (plan.conflictFlagIds ?? []).includes(incomingTicket.id),
      };
      const incomingAction = plan.incomingAction;
      if (incomingAction) {
        const previousSeatNumber = incomingAction.previousSeatNumber;
        if (incomingAction.resolution === 'REASSIGNED') {
          const newSeatNumber = incomingAction.newSeatNumber;
          if (newSeatNumber === null) {
            throw new DomainError('VALIDATION_ERROR', 'Reassigned ticket is missing its new seat');
          }
          const qrToken = await issueTicketQrToken(
            {
              v: 1,
              tid: input.tenantId,
              tk: incomingTicket.id,
              tr: incomingTicket.tripId,
              sn: newSeatNumber,
              os: incomingTicket.originStopId,
              ds: incomingTicket.destinationStopId,
              folio: incomingTicket.folio,
              iat: nowIso,
            },
            this.deps.qrSigner,
          );
          storedIncoming = {
            ...storedIncoming,
            seatNumber: newSeatNumber,
            qrToken,
            conflictFlag: true,
            updatedAt: nowIso,
          };
          await repos.auditLogs.append({
            id: this.deps.ids.next(),
            tenantId: input.tenantId,
            actorUserId: actor.id,
            action: SYNC_CONFLICT_AUDIT_ACTIONS.reassigned,
            entityType: 'ticket',
            entityId: incomingTicket.id,
            metadataJson: JSON.stringify({
              conflictingTicketId: plan.conflictingTicketId,
              tripId: trip.id,
              terminalId: input.terminalId,
              previousSeatNumber,
              newSeatNumber,
            }),
            createdAt: nowIso,
          });
        } else {
          storedIncoming = {
            ...storedIncoming,
            status: plan.incomingStatus ?? 'REQUIRES_REASSIGNMENT',
            conflictFlag: true,
            updatedAt: nowIso,
          };
          await repos.auditLogs.append({
            id: this.deps.ids.next(),
            tenantId: input.tenantId,
            actorUserId: actor.id,
            action: SYNC_CONFLICT_AUDIT_ACTIONS.requiresReassignment,
            entityType: 'ticket',
            entityId: incomingTicket.id,
            metadataJson: JSON.stringify({
              conflictingTicketId: plan.conflictingTicketId,
              tripId: trip.id,
              terminalId: input.terminalId,
              previousSeatNumber,
              creditCents: incomingAction.creditCents,
            }),
            createdAt: nowIso,
          });
        }

        resolutions.push({
          ticketId: incomingTicket.id,
          resolution: incomingAction.resolution,
          previousSeatNumber,
          newSeatNumber: incomingAction.newSeatNumber,
          creditCents: incomingAction.creditCents,
        });
        events.push({
          type: 'ticket.conflict_resolved',
          occurredAt: nowIso,
          tenantId: input.tenantId,
          tripId: trip.id,
          physicalTicketId: plan.conflictingTicketId ?? incomingTicket.id,
          affectedTicketId: incomingTicket.id,
          resolution: incomingAction.resolution,
          previousSeatNumber,
          newSeatNumber: incomingAction.newSeatNumber,
          creditCents: incomingAction.creditCents,
        });
      }

      // Physical POS ticket is accepted after resolving conflicts (and may be
      // reassigned or flagged itself when a POS-POS conflict was lost).
      await repos.tickets.insert(storedIncoming);
      return { replayed: false, ticket: storedIncoming, resolutions, pendingEvents: events };
    });

    pendingEvents = result.pendingEvents;
    await publishAfterCommit(this.deps.events, pendingEvents);
    const { pendingEvents: _pendingEvents, ...publicResult } = result;
    return publicResult;
  }
}
