import { DomainError } from './errors';
import type { PaymentStatus, TicketStatus } from './types';

export interface SegmentRange {
  originStopIndex: number;
  destinationStopIndex: number;
}

export interface SegmentTicketLike extends SegmentRange {
  id: string;
  seatNumber: number;
  status: TicketStatus;
  paymentStatus: PaymentStatus;
  deletedAt?: string | null;
}

/**
 * Authoritative segment overlap rule for ordered stops P0..Pn-1.
 * Two half-open intervals [a, b) and [i, j) overlap iff max(i, a) < min(j, b).
 * Adjacent legs [P0, P1) and [P1, P2) therefore do NOT overlap.
 */
export function segmentsOverlap(a: SegmentRange, b: SegmentRange): boolean {
  return Math.max(a.originStopIndex, b.originStopIndex) < Math.min(a.destinationStopIndex, b.destinationStopIndex);
}

export function assertValidSegment(stopCount: number, originStopIndex: number, destinationStopIndex: number): void {
  const valid =
    Number.isInteger(originStopIndex) &&
    Number.isInteger(destinationStopIndex) &&
    originStopIndex >= 0 &&
    destinationStopIndex <= stopCount - 1 &&
    originStopIndex < destinationStopIndex;
  if (!valid) {
    throw new DomainError('INVALID_SEGMENT', 'Origin and destination stops do not form a valid route segment', {
      originStopIndex,
      destinationStopIndex,
      stopCount,
    });
  }
}

/**
 * A ticket blocks a seat unless it was cancelled, refunded, soft-deleted or
 * moved away after a sync conflict reassignment.
 */
export function isTicketBlockingAvailability(
  ticket: Pick<SegmentTicketLike, 'status' | 'paymentStatus' | 'deletedAt'>,
): boolean {
  if (ticket.deletedAt) return false;
  if (ticket.paymentStatus === 'REFUNDED') return false;
  return ticket.status !== 'CANCELLED' && ticket.status !== 'REQUIRES_REASSIGNMENT';
}

/** Returns active tickets occupying a given seat on any overlapping segment. */
export function findConflictingTicketsForSeat(
  tickets: readonly SegmentTicketLike[],
  seatNumber: number,
  originStopIndex: number,
  destinationStopIndex: number,
): SegmentTicketLike[] {
  const requested: SegmentRange = { originStopIndex, destinationStopIndex };
  return tickets.filter(
    (ticket) =>
      ticket.seatNumber === seatNumber &&
      isTicketBlockingAvailability(ticket) &&
      segmentsOverlap(requested, ticket),
  );
}

/**
 * Returns the map of seat number -> blocking tickets for the requested
 * segment. A seat is available iff it has no entry in this map.
 */
export function getSeatOccupancyForSegment(
  tickets: readonly SegmentTicketLike[],
  originStopIndex: number,
  destinationStopIndex: number,
): Map<number, SegmentTicketLike[]> {
  const occupancy = new Map<number, SegmentTicketLike[]>();
  const requested: SegmentRange = { originStopIndex, destinationStopIndex };

  for (const ticket of tickets) {
    if (!isTicketBlockingAvailability(ticket)) continue;
    if (!segmentsOverlap(requested, ticket)) continue;
    const current = occupancy.get(ticket.seatNumber);
    if (current) {
      current.push(ticket);
    } else {
      occupancy.set(ticket.seatNumber, [ticket]);
    }
  }
  return occupancy;
}

export function getUnavailableSeatNumbers(
  tickets: readonly SegmentTicketLike[],
  originStopIndex: number,
  destinationStopIndex: number,
): Set<number> {
  return new Set(getSeatOccupancyForSegment(tickets, originStopIndex, destinationStopIndex).keys());
}

export function isSeatAvailableForSegment(
  tickets: readonly SegmentTicketLike[],
  seatNumber: number,
  originStopIndex: number,
  destinationStopIndex: number,
): boolean {
  return findConflictingTicketsForSeat(tickets, seatNumber, originStopIndex, destinationStopIndex).length === 0;
}

/** Sorts a copy of stops by stopOrder to derive authoritative stop indices. */
export function orderStopsByStopOrder<T extends { stopOrder: number }>(stops: readonly T[]): T[] {
  return [...stops].sort((a, b) => a.stopOrder - b.stopOrder);
}
