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
  incomingSeatNumber: number;
  actions: ConflictTicketAction[];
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
 * `REQUIRES_REASSIGNMENT` with a credit recommendation. Two physical POS
 * tickets for the same seat and overlapping segment are never silently
 * double-booked: they raise `PHYSICAL_TICKET_CONFLICT` for manual resolution.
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

  const conflictingOnline = sameTripBlocking.filter((ticket) => {
    const range = rangeFor(ticket);
    if (ticket.seatNumber !== incomingTicket.seatNumber) return false;
    if (!segmentsOverlap(incomingRange, range)) return false;
    if (ticket.saleChannel === 'POS_OFFLINE') {
      throw new DomainError('PHYSICAL_TICKET_CONFLICT', 'Two physical POS tickets overlap on the same seat and segment', {
        tripId: incomingTicket.tripId,
        seatNumber: incomingTicket.seatNumber,
        incomingTicketId: incomingTicket.id,
        existingTicketId: ticket.id,
      });
    }
    return true;
  }).sort(compareOldestFirst);

  for (const onlineTicket of conflictingOnline) {
    const ownBlocker = blockers.find((blocker) => blocker.ticket.id === onlineTicket.id);
    const range = rangeFor(onlineTicket);
    let reassignedSeat: number | null = null;

    for (let candidate = 1; candidate <= totalSeats; candidate += 1) {
      const occupied = blockers.some(
        (blocker) =>
          blocker.blocking &&
          blocker.ticket.id !== onlineTicket.id &&
          blocker.seatNumber === candidate &&
          segmentsOverlap(blocker.range, range),
      );
      if (!occupied) {
        reassignedSeat = candidate;
        break;
      }
    }

    if (reassignedSeat !== null) {
      if (ownBlocker) ownBlocker.seatNumber = reassignedSeat;
      plan.actions.push({
        ticketId: onlineTicket.id,
        resolution: 'REASSIGNED',
        previousSeatNumber: onlineTicket.seatNumber,
        newSeatNumber: reassignedSeat,
        creditCents: 0,
      });
    } else {
      // The flag no longer blocks the seat; the paid passenger needs a credit/refund.
      if (ownBlocker) ownBlocker.blocking = false;
      plan.actions.push({
        ticketId: onlineTicket.id,
        resolution: 'REQUIRES_REASSIGNMENT',
        previousSeatNumber: onlineTicket.seatNumber,
        newSeatNumber: null,
        creditCents: onlineTicket.paymentStatus === 'PAID' ? onlineTicket.priceCents : 0,
      });
    }
  }

  return plan;
}
