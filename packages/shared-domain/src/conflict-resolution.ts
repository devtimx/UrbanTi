import { DomainError } from './errors';
import { assertValidSegment, isTicketBlockingAvailability, segmentsOverlap, type SegmentRange } from './segment';
import type { PaymentStatus, SaleChannel, TicketStatus } from './types';

/** Minimal ticket projection required to reconcile an offline POS sale during sync. */
export interface ConflictTicketSnapshot {
  id: string;
  tripId: string;
  seatNumber: number;
  originStopId: string;
  destinationStopId: string;
  status: TicketStatus;
  paymentStatus: PaymentStatus;
  saleChannel: SaleChannel;
  priceCents: number;
  createdAt: string;
  deletedAt?: string | null;
}

export type ConflictResolutionKind = 'REASSIGNED' | 'REQUIRES_REASSIGNMENT';

export interface ConflictTicketAction {
  ticketId: string;
  resolution: ConflictResolutionKind;
  previousSeatNumber: number;
  newSeatNumber: number | null;
  /** Amount recommended for automatic credit/refund; 0 when reassigned or unpaid. */
  creditCents: number;
}

export interface PosSyncConflictPlan {
  incomingTicketId: string;
  /** Final seat for the incoming ticket (may change when it loses a POS-POS conflict). */
  incomingSeatNumber: number;
  /** Actions applied to tickets already stored on the server. */
  actions: ConflictTicketAction[];
  /**
   * Present when the incoming physical ticket loses a POS-POS conflict and is
   * reassigned to another free seat or flagged for dispatcher assistance.
   */
  incomingAction?: ConflictTicketAction;
  /** Final status for the incoming ticket when it loses a POS-POS conflict. */
  incomingStatus?: TicketStatus;
  /** Tickets participating in a POS-POS conflict that must carry `conflict_flag = true`. */
  conflictFlagIds?: string[];
  /** Existing physical ticket that keeps its seat when the incoming POS ticket loses. */
  conflictingTicketId?: string;
}

export interface ResolvePosSyncConflictInput {
  incomingTicket: ConflictTicketSnapshot;
  existingTickets: readonly ConflictTicketSnapshot[];
  /** Ordered stop IDs of the trip route: P0, P1, ... Pn-1. */
  stopIds: readonly string[];
  totalSeats: number;
}

interface WorkingBlocker {
  ticket: ConflictTicketSnapshot;
  range: SegmentRange;
  seatNumber: number;
  blocking: boolean;
}

function compareOldestFirst(a: ConflictTicketSnapshot, b: ConflictTicketSnapshot): number {
  const aMs = Date.parse(a.createdAt);
  const bMs = Date.parse(b.createdAt);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs;
  if (a.createdAt !== b.createdAt) return a.createdAt.localeCompare(b.createdAt);
  return a.id.localeCompare(b.id);
}

function sameVerifiedTimestamp(a: string, b: string): boolean {
  if (a === b) return true;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  return Number.isFinite(aMs) && Number.isFinite(bMs) && aMs === bMs;
}

function findLowestFreeSeat(
  blockers: readonly WorkingBlocker[],
  excludeTicketId: string,
  range: SegmentRange,
  totalSeats: number,
): number | null {
  for (let candidate = 1; candidate <= totalSeats; candidate += 1) {
    const occupied = blockers.some(
      (blocker) =>
        blocker.blocking &&
        blocker.ticket.id !== excludeTicketId &&
        blocker.seatNumber === candidate &&
        segmentsOverlap(blocker.range, range),
    );
    if (!occupied) return candidate;
  }
  return null;
}

function buildStopIndex(stopIds: readonly string[]): Map<string, number> {
  const index = new Map<string, number>();
  stopIds.forEach((stopId, position) => {
    if (index.has(stopId)) {
      throw new DomainError('VALIDATION_ERROR', 'Route stop IDs must be unique', { stopId });
    }
    index.set(stopId, position);
  });
  return index;
}

function toSegmentRange(
  ticket: ConflictTicketSnapshot,
  stopIndex: ReadonlyMap<string, number>,
  stopCount: number,
): SegmentRange {
  const originStopIndex = stopIndex.get(ticket.originStopId);
  const destinationStopIndex = stopIndex.get(ticket.destinationStopId);
  if (originStopIndex === undefined || destinationStopIndex === undefined) {
    throw new DomainError('INVALID_SEGMENT', 'Ticket stops do not belong to the trip route', {
      ticketId: ticket.id,
      originStopId: ticket.originStopId,
      destinationStopId: ticket.destinationStopId,
    });
  }
  assertValidSegment(stopCount, originStopIndex, destinationStopIndex);
  return { originStopIndex, destinationStopIndex };
}

/**
 * Deterministic offline-sync conflict resolver.
 *
 * Physical POS tickets win over online reservations: the incoming POS ticket
 * keeps its seat, and conflicting active online tickets are either reassigned
 * to the lowest free seat on the same trip for their exact segment or flagged
 * `REQUIRES_REASSIGNMENT` with a credit recommendation.
 *
 * When two physical POS tickets overlap on the same seat and segment, the
 * older verified timestamp keeps the seat (SPEC 4.6). The affected passenger
 * is reassigned to the lowest free seat for the same segment, or flagged
 * `REQUIRES_REASSIGNMENT` so the dispatcher is alerted before boarding; both
 * records receive `conflict_flag = true`. Exact timestamp ties are ambiguous
 * and raise `PHYSICAL_TICKET_CONFLICT` for manual resolution.
 */
export function resolvePosSyncConflict(input: ResolvePosSyncConflictInput): PosSyncConflictPlan {
  const { incomingTicket, existingTickets, stopIds, totalSeats } = input;

  if (incomingTicket.saleChannel !== 'POS_OFFLINE') {
    throw new DomainError('VALIDATION_ERROR', 'Only POS_OFFLINE tickets can be reconciled with POS priority', {
      ticketId: incomingTicket.id,
      saleChannel: incomingTicket.saleChannel,
    });
  }
  if (!Number.isInteger(totalSeats) || totalSeats < 1) {
    throw new DomainError('VALIDATION_ERROR', 'Vehicle totalSeats must be a positive integer', { totalSeats });
  }
  if (!Number.isInteger(incomingTicket.seatNumber) || incomingTicket.seatNumber < 1 || incomingTicket.seatNumber > totalSeats) {
    throw new DomainError('VALIDATION_ERROR', 'Incoming ticket seat is outside the vehicle capacity', {
      ticketId: incomingTicket.id,
      seatNumber: incomingTicket.seatNumber,
      totalSeats,
    });
  }

  const stopIndex = buildStopIndex(stopIds);
  const stopCount = stopIds.length;
  const incomingRange = toSegmentRange(incomingTicket, stopIndex, stopCount);

  const plan: PosSyncConflictPlan = {
    incomingTicketId: incomingTicket.id,
    incomingSeatNumber: incomingTicket.seatNumber,
    actions: [],
  };
  if (!isTicketBlockingAvailability(incomingTicket)) return plan;

  const sameTripBlocking = existingTickets.filter(
    (ticket) =>
      ticket.id !== incomingTicket.id &&
      ticket.tripId === incomingTicket.tripId &&
      isTicketBlockingAvailability(ticket),
  );
  const ranges = new Map<string, SegmentRange>();
  const rangeFor = (ticket: ConflictTicketSnapshot): SegmentRange => {
    const cached = ranges.get(ticket.id);
    if (cached) return cached;
    const range = toSegmentRange(ticket, stopIndex, stopCount);
    ranges.set(ticket.id, range);
    return range;
  };

  const incomingBlocker: WorkingBlocker = {
    ticket: incomingTicket,
    range: incomingRange,
    seatNumber: incomingTicket.seatNumber,
    blocking: true,
  };
  const blockers: WorkingBlocker[] = [
    incomingBlocker,
    ...sameTripBlocking.map((ticket) => ({
      ticket,
      range: rangeFor(ticket),
      seatNumber: ticket.seatNumber,
      blocking: true,
    })),
  ];

  const conflictingOnSeat = sameTripBlocking.filter((ticket) => {
    const range = rangeFor(ticket);
    return ticket.seatNumber === incomingTicket.seatNumber && segmentsOverlap(incomingRange, range);
  });
  const conflictingPos = conflictingOnSeat
    .filter((ticket) => ticket.saleChannel === 'POS_OFFLINE')
    .sort(compareOldestFirst);
  const conflictingOnline = conflictingOnSeat
    .filter((ticket) => ticket.saleChannel !== 'POS_OFFLINE')
    .sort(compareOldestFirst);

  const applyActionToBlocker = (action: ConflictTicketAction, ownBlocker: WorkingBlocker | undefined): void => {
    if (action.resolution === 'REASSIGNED' && action.newSeatNumber !== null) {
      if (ownBlocker) ownBlocker.seatNumber = action.newSeatNumber;
    } else {
      // A flagged ticket no longer occupies the seat and needs dispatcher resolution.
      if (ownBlocker) ownBlocker.blocking = false;
    }
    plan.actions.push(action);
  };

  if (conflictingPos.length > 0) {
    const tied = conflictingPos.find((ticket) =>
      sameVerifiedTimestamp(incomingTicket.createdAt, ticket.createdAt),
    );
    if (tied) {
      throw new DomainError('PHYSICAL_TICKET_CONFLICT', 'Two physical POS tickets overlap on the same seat and segment at the same verified timestamp', {
        tripId: incomingTicket.tripId,
        seatNumber: incomingTicket.seatNumber,
        incomingTicketId: incomingTicket.id,
        existingTicketId: tied.id,
      });
    }

    // Oldest verified timestamp keeps the seat (SPEC 4.6); compareOldestFirst is
    // only used after exact timestamp ties were rejected above.
    const oldestExisting = conflictingPos[0]!;
    const incomingLoses = compareOldestFirst(oldestExisting, incomingTicket) < 0;
    plan.conflictFlagIds = [incomingTicket.id, ...conflictingPos.map((ticket) => ticket.id)];

    if (incomingLoses) {
      plan.conflictingTicketId = oldestExisting.id;
      const reassignedSeat = findLowestFreeSeat(blockers, incomingTicket.id, incomingRange, totalSeats);
      if (reassignedSeat !== null) {
        incomingBlocker.seatNumber = reassignedSeat;
        plan.incomingSeatNumber = reassignedSeat;
        plan.incomingAction = {
          ticketId: incomingTicket.id,
          resolution: 'REASSIGNED',
          previousSeatNumber: incomingTicket.seatNumber,
          newSeatNumber: reassignedSeat,
          creditCents: 0,
        };
      } else {
        // The incoming physical ticket is flagged for dispatcher assistance and
        // stops blocking the seat so it cannot be boarded double-booked.
        incomingBlocker.blocking = false;
        plan.incomingStatus = 'REQUIRES_REASSIGNMENT';
        plan.incomingAction = {
          ticketId: incomingTicket.id,
          resolution: 'REQUIRES_REASSIGNMENT',
          previousSeatNumber: incomingTicket.seatNumber,
          newSeatNumber: null,
          creditCents: incomingTicket.paymentStatus === 'PAID' ? incomingTicket.priceCents : 0,
        };
      }
    } else {
      for (const existingPos of conflictingPos) {
        const ownBlocker = blockers.find((blocker) => blocker.ticket.id === existingPos.id);
        const range = rangeFor(existingPos);
        const reassignedSeat = findLowestFreeSeat(blockers, existingPos.id, range, totalSeats);
        if (reassignedSeat !== null) {
          applyActionToBlocker(
            {
              ticketId: existingPos.id,
              resolution: 'REASSIGNED',
              previousSeatNumber: existingPos.seatNumber,
              newSeatNumber: reassignedSeat,
              creditCents: 0,
            },
            ownBlocker,
          );
        } else {
          applyActionToBlocker(
            {
              ticketId: existingPos.id,
              resolution: 'REQUIRES_REASSIGNMENT',
              previousSeatNumber: existingPos.seatNumber,
              newSeatNumber: null,
              creditCents: existingPos.paymentStatus === 'PAID' ? existingPos.priceCents : 0,
            },
            ownBlocker,
          );
        }
      }
    }
  }

  for (const onlineTicket of conflictingOnline) {
    const ownBlocker = blockers.find((blocker) => blocker.ticket.id === onlineTicket.id);
    const range = rangeFor(onlineTicket);
    const reassignedSeat = findLowestFreeSeat(blockers, onlineTicket.id, range, totalSeats);

    if (reassignedSeat !== null) {
      applyActionToBlocker(
        {
          ticketId: onlineTicket.id,
          resolution: 'REASSIGNED',
          previousSeatNumber: onlineTicket.seatNumber,
          newSeatNumber: reassignedSeat,
          creditCents: 0,
        },
        ownBlocker,
      );
    } else {
      applyActionToBlocker(
        {
          ticketId: onlineTicket.id,
          resolution: 'REQUIRES_REASSIGNMENT',
          previousSeatNumber: onlineTicket.seatNumber,
          newSeatNumber: null,
          creditCents: onlineTicket.paymentStatus === 'PAID' ? onlineTicket.priceCents : 0,
        },
        ownBlocker,
      );
    }
  }

  return plan;
}
