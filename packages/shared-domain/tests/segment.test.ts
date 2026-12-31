import { describe, expect, it } from 'vitest';
import {
  assertValidSegment,
  findConflictingTicketsForSeat,
  getSeatOccupancyForSegment,
  getUnavailableSeatNumbers,
  isSeatAvailableForSegment,
  isTicketBlockingAvailability,
  segmentsOverlap,
  type SegmentTicketLike,
} from '../src';

function ticket(overrides: Partial<SegmentTicketLike> & Pick<SegmentTicketLike, 'seatNumber' | 'originStopIndex' | 'destinationStopIndex'>): SegmentTicketLike {
  return {
    id: `t-${overrides.seatNumber}-${overrides.originStopIndex}-${overrides.destinationStopIndex}`,
    status: 'ACTIVE',
    paymentStatus: 'PAID',
    deletedAt: null,
    ...overrides,
  };
}

describe('segment interval overlap [origin, destination)', () => {
  it('allows adjacent non-overlapping legs [P0,P1) and [P1,P2)', () => {
    expect(segmentsOverlap({ originStopIndex: 0, destinationStopIndex: 1 }, { originStopIndex: 1, destinationStopIndex: 2 })).toBe(false);
  });

  it('detects identical, partial and contained overlaps', () => {
    expect(segmentsOverlap({ originStopIndex: 1, destinationStopIndex: 2 }, { originStopIndex: 1, destinationStopIndex: 2 })).toBe(true);
    expect(segmentsOverlap({ originStopIndex: 0, destinationStopIndex: 2 }, { originStopIndex: 1, destinationStopIndex: 3 })).toBe(true);
    expect(segmentsOverlap({ originStopIndex: 0, destinationStopIndex: 3 }, { originStopIndex: 1, destinationStopIndex: 2 })).toBe(true);
    expect(segmentsOverlap({ originStopIndex: 1, destinationStopIndex: 3 }, { originStopIndex: 0, destinationStopIndex: 2 })).toBe(true);
  });

  it('allows fully disjoint segments and reversed boundary comparison', () => {
    expect(segmentsOverlap({ originStopIndex: 0, destinationStopIndex: 1 }, { originStopIndex: 2, destinationStopIndex: 3 })).toBe(false);
    expect(segmentsOverlap({ originStopIndex: 2, destinationStopIndex: 3 }, { originStopIndex: 0, destinationStopIndex: 1 })).toBe(false);
  });

  it('reuses the same seat on consecutive legs but rejects overlapping legs', () => {
    const tickets = [ticket({ seatNumber: 3, originStopIndex: 1, destinationStopIndex: 2 })];
    expect(isSeatAvailableForSegment(tickets, 3, 0, 1)).toBe(true);
    expect(isSeatAvailableForSegment(tickets, 3, 2, 3)).toBe(true);
    expect(isSeatAvailableForSegment(tickets, 3, 1, 2)).toBe(false);
    expect(isSeatAvailableForSegment(tickets, 3, 0, 2)).toBe(false);
    expect(isSeatAvailableForSegment(tickets, 3, 1, 3)).toBe(false);
    expect(isSeatAvailableForSegment(tickets, 3, 0, 3)).toBe(false);
    expect(isSeatAvailableForSegment(tickets, 4, 0, 3)).toBe(true);
  });

  it('ignores cancelled, refunded, soft-deleted and requires-reassignment tickets', () => {
    const tickets = [
      ticket({ seatNumber: 1, originStopIndex: 0, destinationStopIndex: 3, status: 'CANCELLED' }),
      ticket({ seatNumber: 2, originStopIndex: 0, destinationStopIndex: 3, paymentStatus: 'REFUNDED' }),
      ticket({ seatNumber: 4, originStopIndex: 0, destinationStopIndex: 3, deletedAt: '2030-01-01T00:00:00.000Z' }),
      ticket({ seatNumber: 5, originStopIndex: 0, destinationStopIndex: 3, status: 'REQUIRES_REASSIGNMENT' }),
      ticket({ seatNumber: 6, originStopIndex: 0, destinationStopIndex: 3, status: 'BOARDED' }),
    ];
    expect(isTicketBlockingAvailability(tickets[0]!)).toBe(false);
    expect(isTicketBlockingAvailability(tickets[1]!)).toBe(false);
    expect(isTicketBlockingAvailability(tickets[2]!)).toBe(false);
    expect(isTicketBlockingAvailability(tickets[3]!)).toBe(false);
    expect(isTicketBlockingAvailability(tickets[4]!)).toBe(true);
    expect([...getUnavailableSeatNumbers(tickets, 0, 3)]).toEqual([6]);
  });

  it('returns occupancy map with only overlapping tickets per seat', () => {
    const tickets = [
      ticket({ seatNumber: 7, originStopIndex: 0, destinationStopIndex: 1 }),
      ticket({ seatNumber: 7, originStopIndex: 2, destinationStopIndex: 3 }),
      ticket({ seatNumber: 8, originStopIndex: 1, destinationStopIndex: 3 }),
    ];
    const occupancy = getSeatOccupancyForSegment(tickets, 1, 2);
    expect([...occupancy.keys()]).toEqual([8]);
    expect(findConflictingTicketsForSeat(tickets, 7, 1, 2)).toHaveLength(0);
    expect(findConflictingTicketsForSeat(tickets, 8, 1, 2)).toHaveLength(1);
  });

  it('validates segment bounds', () => {
    expect(() => assertValidSegment(4, 0, 3)).not.toThrow();
    expect(() => assertValidSegment(4, 2, 2)).toThrowError(/valid route segment/);
    expect(() => assertValidSegment(4, 3, 2)).toThrowError(/valid route segment/);
    expect(() => assertValidSegment(4, -1, 2)).toThrowError(/valid route segment/);
    expect(() => assertValidSegment(4, 0, 4)).toThrowError(/valid route segment/);
    expect(() => assertValidSegment(4, 0.5, 2)).toThrowError(/valid route segment/);
  });
});
