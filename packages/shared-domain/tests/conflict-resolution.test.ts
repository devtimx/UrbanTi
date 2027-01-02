import { describe, expect, it } from 'vitest';
import { DomainError, resolvePosSyncConflict, type ConflictTicketSnapshot } from '../src';

const STOPS = ['stop-0', 'stop-1', 'stop-2', 'stop-3'] as const;

function ticket(overrides: Partial<ConflictTicketSnapshot> & { id: string }): ConflictTicketSnapshot {
  return {
    tripId: 'trip-1',
    seatNumber: 1,
    originStopId: STOPS[0],
    destinationStopId: STOPS[3],
    status: 'ACTIVE',
    paymentStatus: 'PAID',
    saleChannel: 'WEB_PWA',
    priceCents: 6000,
    createdAt: '2030-01-15T09:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

function posTicket(overrides: Partial<ConflictTicketSnapshot> = {}): ConflictTicketSnapshot {
  return ticket({ id: 'pos-1', saleChannel: 'POS_OFFLINE', ...overrides });
}

function expectDomainError(fn: () => unknown, code: string): DomainError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
    return error as DomainError;
  }
  throw new Error(`Expected DomainError ${code} but no error was thrown`);
}

describe('resolvePosSyncConflict (physical POS priority)', () => {
  it('accepts the POS ticket without touching adjacent non-overlapping online legs', () => {
    const incoming = posTicket({
      seatNumber: 1,
      originStopId: STOPS[1],
      destinationStopId: STOPS[3],
    });
    const adjacentOnline = ticket({
      id: 'web-adjacent',
      seatNumber: 1,
      originStopId: STOPS[0],
      destinationStopId: STOPS[1],
    });

    const plan = resolvePosSyncConflict({
      incomingTicket: incoming,
      existingTickets: [adjacentOnline],
      stopIds: STOPS,
      totalSeats: 15,
    });

    expect(plan).toEqual({ incomingTicketId: 'pos-1', incomingSeatNumber: 1, actions: [] });
  });

  it('reassigns an overlapping active online reservation to the lowest free seat', () => {
    const online = ticket({ id: 'web-1', seatNumber: 1, priceCents: 6000 });

    const plan = resolvePosSyncConflict({
      incomingTicket: posTicket(),
      existingTickets: [online],
      stopIds: STOPS,
      totalSeats: 15,
    });

    expect(plan.actions).toEqual([
      {
        ticketId: 'web-1',
        resolution: 'REASSIGNED',
        previousSeatNumber: 1,
        newSeatNumber: 2,
        creditCents: 0,
      },
    ]);
  });

  it('skips candidate seats occupied even by adjacent legs that overlap the online passenger segment', () => {
    const conflictOnline = ticket({
      id: 'web-conflict',
      seatNumber: 1,
      originStopId: STOPS[0],
      destinationStopId: STOPS[2],
    });
    const seatTwoPartial = ticket({
      id: 'web-seat-2',
      seatNumber: 2,
      originStopId: STOPS[0],
      destinationStopId: STOPS[1],
    });
    const incoming = posTicket({
      seatNumber: 1,
      originStopId: STOPS[1],
      destinationStopId: STOPS[3],
    });

    const plan = resolvePosSyncConflict({
      incomingTicket: incoming,
      existingTickets: [conflictOnline, seatTwoPartial],
      stopIds: STOPS,
      totalSeats: 15,
    });

    // Seat 2 is blocked for [s0, s2) by the [s0, s1) ticket even though that
    // ticket does not overlap the incoming [s1, s3) physical sale.
    expect(plan.actions).toEqual([
      {
        ticketId: 'web-conflict',
        resolution: 'REASSIGNED',
        previousSeatNumber: 1,
        newSeatNumber: 3,
        creditCents: 0,
      },
    ]);
  });

  it('reassigns multiple online conflicts deterministically in oldest-first order without collisions', () => {
    const newer = ticket({ id: 'web-b', seatNumber: 1, createdAt: '2030-01-15T09:05:00.000Z' });
    const older = ticket({ id: 'web-a', seatNumber: 1, createdAt: '2030-01-15T09:01:00.000Z' });

    const plan = resolvePosSyncConflict({
      incomingTicket: posTicket(),
      existingTickets: [newer, older],
      stopIds: STOPS,
      totalSeats: 3,
    });

    expect(plan.actions).toEqual([
      {
        ticketId: 'web-a',
        resolution: 'REASSIGNED',
        previousSeatNumber: 1,
        newSeatNumber: 2,
        creditCents: 0,
      },
      {
        ticketId: 'web-b',
        resolution: 'REASSIGNED',
        previousSeatNumber: 1,
        newSeatNumber: 3,
        creditCents: 0,
      },
    ]);
  });

  it('flags REQUIRES_REASSIGNMENT with a credit recommendation when no seat is free', () => {
    const onlinePaid = ticket({ id: 'web-paid', seatNumber: 1, priceCents: 6000, paymentStatus: 'PAID' });
    const seatTwo = ticket({ id: 'web-2', seatNumber: 2 });
    const seatThree = ticket({ id: 'web-3', seatNumber: 3 });

    const plan = resolvePosSyncConflict({
      incomingTicket: posTicket(),
      existingTickets: [onlinePaid, seatTwo, seatThree],
      stopIds: STOPS,
      totalSeats: 3,
    });

    expect(plan.actions).toEqual([
      {
        ticketId: 'web-paid',
        resolution: 'REQUIRES_REASSIGNMENT',
        previousSeatNumber: 1,
        newSeatNumber: null,
        creditCents: 6000,
      },
    ]);
  });

  it('does not recommend credit for unpaid tickets and ignores cancelled, refunded, deleted or already-flagged rows', () => {
    const pending = ticket({ id: 'web-pending', seatNumber: 1, paymentStatus: 'PENDING', priceCents: 6000 });
    const ignored = [
      ticket({ id: 'web-cancelled', seatNumber: 1, status: 'CANCELLED' }),
      ticket({ id: 'web-refunded', seatNumber: 1, paymentStatus: 'REFUNDED' }),
      ticket({ id: 'web-deleted', seatNumber: 1, deletedAt: '2030-01-15T09:30:00.000Z' }),
      ticket({ id: 'web-flagged', seatNumber: 1, status: 'REQUIRES_REASSIGNMENT' }),
    ];

    const plan = resolvePosSyncConflict({
      incomingTicket: posTicket(),
      existingTickets: [pending, ...ignored],
      stopIds: STOPS,
      totalSeats: 2,
    });

    // Seat 2 is free, but prove creditCents = 0 when full capacity is forced.
    expect(plan.actions).toEqual([
      {
        ticketId: 'web-pending',
        resolution: 'REASSIGNED',
        previousSeatNumber: 1,
        newSeatNumber: 2,
        creditCents: 0,
      },
    ]);

    const fullPlan = resolvePosSyncConflict({
      incomingTicket: posTicket(),
      existingTickets: [pending, ignored[0]!, ticket({ id: 'web-seat-2', seatNumber: 2 })],
      stopIds: STOPS,
      totalSeats: 2,
    });
    expect(fullPlan.actions).toEqual([
      {
        ticketId: 'web-pending',
        resolution: 'REQUIRES_REASSIGNMENT',
        previousSeatNumber: 1,
        newSeatNumber: null,
        creditCents: 0,
      },
    ]);
  });

  it('rejects two physical POS tickets overlapping on the same seat and segment at the exact same timestamp', () => {
    const error = expectDomainError(
      () =>
        resolvePosSyncConflict({
          incomingTicket: posTicket(),
          existingTickets: [posTicket({ id: 'pos-other', saleChannel: 'POS_OFFLINE' })],
          stopIds: STOPS,
          totalSeats: 15,
        }),
      'PHYSICAL_TICKET_CONFLICT',
    );
    expect(error.details).toMatchObject({
      tripId: 'trip-1',
      seatNumber: 1,
      incomingTicketId: 'pos-1',
      existingTicketId: 'pos-other',
    });
  });

  it('reassigns a newer incoming POS ticket when an older physical POS ticket keeps the seat', () => {
    const existingOld = posTicket({
      id: 'pos-old',
      createdAt: '2030-01-15T09:01:00.000Z',
    });
    const incomingNew = posTicket({
      id: 'pos-new',
      createdAt: '2030-01-15T09:05:00.000Z',
    });

    const plan = resolvePosSyncConflict({
      incomingTicket: incomingNew,
      existingTickets: [existingOld],
      stopIds: STOPS,
      totalSeats: 15,
    });

    expect(plan).toEqual({
      incomingTicketId: 'pos-new',
      incomingSeatNumber: 2,
      actions: [],
      incomingAction: {
        ticketId: 'pos-new',
        resolution: 'REASSIGNED',
        previousSeatNumber: 1,
        newSeatNumber: 2,
        creditCents: 0,
      },
      conflictFlagIds: ['pos-new', 'pos-old'],
      conflictingTicketId: 'pos-old',
    });
  });

  it('reassigns the existing newer POS ticket when the incoming POS ticket is older', () => {
    const existingNew = posTicket({
      id: 'pos-new',
      createdAt: '2030-01-15T09:05:00.000Z',
    });
    const incomingOld = posTicket({
      id: 'pos-old',
      createdAt: '2030-01-15T09:01:00.000Z',
    });

    const plan = resolvePosSyncConflict({
      incomingTicket: incomingOld,
      existingTickets: [existingNew],
      stopIds: STOPS,
      totalSeats: 15,
    });

    expect(plan).toEqual({
      incomingTicketId: 'pos-old',
      incomingSeatNumber: 1,
      actions: [
        {
          ticketId: 'pos-new',
          resolution: 'REASSIGNED',
          previousSeatNumber: 1,
          newSeatNumber: 2,
          creditCents: 0,
        },
      ],
      conflictFlagIds: ['pos-old', 'pos-new'],
    });
  });

  it('flags the newer incoming POS ticket REQUIRES_REASSIGNMENT with a credit recommendation when no seat is free', () => {
    const existingOld = posTicket({
      id: 'pos-old',
      createdAt: '2030-01-15T09:01:00.000Z',
    });
    const onlineSeatTwo = ticket({
      id: 'web-seat-2',
      seatNumber: 2,
    });
    const incomingNew = posTicket({
      id: 'pos-new',
      createdAt: '2030-01-15T09:05:00.000Z',
      priceCents: 6000,
    });

    const plan = resolvePosSyncConflict({
      incomingTicket: incomingNew,
      existingTickets: [existingOld, onlineSeatTwo],
      stopIds: STOPS,
      totalSeats: 2,
    });

    expect(plan).toEqual({
      incomingTicketId: 'pos-new',
      incomingSeatNumber: 1,
      actions: [],
      incomingAction: {
        ticketId: 'pos-new',
        resolution: 'REQUIRES_REASSIGNMENT',
        previousSeatNumber: 1,
        newSeatNumber: null,
        creditCents: 6000,
      },
      incomingStatus: 'REQUIRES_REASSIGNMENT',
      conflictFlagIds: ['pos-new', 'pos-old'],
      conflictingTicketId: 'pos-old',
    });
  });

  it('keeps deterministic order when the incoming older POS ticket displaces multiple newer POS tickets', () => {
    const incomingOld = posTicket({
      id: 'pos-old',
      createdAt: '2030-01-15T09:01:00.000Z',
    });
    const newerA = posTicket({
      id: 'pos-new-a',
      createdAt: '2030-01-15T09:02:00.000Z',
    });
    const newerB = posTicket({
      id: 'pos-new-b',
      createdAt: '2030-01-15T09:03:00.000Z',
    });

    const plan = resolvePosSyncConflict({
      incomingTicket: incomingOld,
      existingTickets: [newerB, newerA],
      stopIds: STOPS,
      totalSeats: 3,
    });

    expect(plan.actions).toEqual([
      {
        ticketId: 'pos-new-a',
        resolution: 'REASSIGNED',
        previousSeatNumber: 1,
        newSeatNumber: 2,
        creditCents: 0,
      },
      {
        ticketId: 'pos-new-b',
        resolution: 'REASSIGNED',
        previousSeatNumber: 1,
        newSeatNumber: 3,
        creditCents: 0,
      },
    ]);
  });

  it('rejects invalid inputs: non-POS incoming, bad capacity, invalid seat or unknown stops', () => {
    const existing: ConflictTicketSnapshot[] = [];
    expectDomainError(
      () =>
        resolvePosSyncConflict({
          incomingTicket: ticket({ id: 'web-1', saleChannel: 'WEB_PWA' }),
          existingTickets: existing,
          stopIds: STOPS,
          totalSeats: 15,
        }),
      'VALIDATION_ERROR',
    );
    expectDomainError(
      () =>
        resolvePosSyncConflict({
          incomingTicket: posTicket(),
          existingTickets: existing,
          stopIds: STOPS,
          totalSeats: 0,
        }),
      'VALIDATION_ERROR',
    );
    expectDomainError(
      () =>
        resolvePosSyncConflict({
          incomingTicket: posTicket({ seatNumber: 16 }),
          existingTickets: existing,
          stopIds: STOPS,
          totalSeats: 15,
        }),
      'VALIDATION_ERROR',
    );
    expectDomainError(
      () =>
        resolvePosSyncConflict({
          incomingTicket: posTicket({ destinationStopId: 'stop-unknown' }),
          existingTickets: existing,
          stopIds: STOPS,
          totalSeats: 15,
        }),
      'INVALID_SEGMENT',
    );
    expectDomainError(
      () =>
        resolvePosSyncConflict({
          incomingTicket: posTicket(),
          existingTickets: existing,
          stopIds: ['stop-0', 'stop-1', 'stop-1'],
          totalSeats: 15,
        }),
      'VALIDATION_ERROR',
    );
  });
});
