import { describe, expect, it } from 'vitest';
import {
  countOccupiedSeats,
  evaluateFillCapacityDispatch,
  evaluateTripSaleWindow,
  getFillCapacityProgress,
  nextFillCapacityStatus,
  parseLocalDeparture,
} from '../src';

describe('trip scheduling modes', () => {
  const route = { fixedScheduleCutoffMinutes: 15 };

  it('transitions FILL_CAPACITY FORMING -> BOARDING at the threshold', () => {
    const below = getFillCapacityProgress({ occupiedSeatNumbers: [1, 2], totalSeats: 15, minPassengersToDepart: 3 });
    expect(below).toEqual({
      occupiedSeats: 2,
      totalSeats: 15,
      minPassengersToDepart: 3,
      remainingToDepart: 1,
      isReadyToDepart: false,
    });
    expect(nextFillCapacityStatus(below, 'FORMING')).toBe('FORMING');

    const atThreshold = getFillCapacityProgress({ occupiedSeatNumbers: [1, 2, 2, 3], totalSeats: 15, minPassengersToDepart: 3 });
    expect(atThreshold.occupiedSeats).toBe(3);
    expect(atThreshold.isReadyToDepart).toBe(true);
    expect(atThreshold.remainingToDepart).toBe(0);
    expect(nextFillCapacityStatus(atThreshold, 'FORMING')).toBe('BOARDING');
    // Already boarding stays boarding; never regresses on query.
    expect(nextFillCapacityStatus(atThreshold, 'BOARDING')).toBe('BOARDING');
    expect(nextFillCapacityStatus(atThreshold, 'IN_TRANSIT')).toBe('IN_TRANSIT');
  });

  it('counts only blocking distinct seats', () => {
    const tickets = [
      { seatNumber: 1, status: 'ACTIVE' as const, paymentStatus: 'PAID' as const, deletedAt: null },
      { seatNumber: 1, status: 'BOARDED' as const, paymentStatus: 'PAID' as const, deletedAt: null },
      { seatNumber: 2, status: 'CANCELLED' as const, paymentStatus: 'PAID' as const, deletedAt: null },
      { seatNumber: 3, status: 'ACTIVE' as const, paymentStatus: 'REFUNDED' as const, deletedAt: null },
      { seatNumber: 4, status: 'ACTIVE' as const, paymentStatus: 'PAID' as const, deletedAt: '2030-01-01T00:00:00.000Z' },
      { seatNumber: 5, status: 'ACTIVE' as const, paymentStatus: 'PENDING' as const, deletedAt: null },
    ];
    expect(countOccupiedSeats(tickets)).toBe(2);
  });

  it('closes fixed-schedule sales exactly at cutoff', () => {
    const departure = parseLocalDeparture('2030-01-15', '12:00');
    const trip = { mode: 'FIXED_SCHEDULE' as const, status: 'SCHEDULED' as const, departureDate: '2030-01-15', scheduledTime: '12:00' };

    const early = evaluateTripSaleWindow({ trip, route, now: new Date(departure.getTime() - 16 * 60_000) });
    expect(early.allowed).toBe(true);
    expect(early.salesCloseAt?.getTime()).toBe(departure.getTime() - 15 * 60_000);

    const exactlyCutoff = evaluateTripSaleWindow({ trip, route, now: new Date(departure.getTime() - 15 * 60_000) });
    expect(exactlyCutoff.allowed).toBe(false);
    expect(exactlyCutoff.code).toBe('SALES_CLOSED_FOR_FIXED_SCHEDULE');

    const afterDeparture = evaluateTripSaleWindow({ trip, route, now: new Date(departure.getTime() + 60_000) });
    expect(afterDeparture.allowed).toBe(false);
    expect(afterDeparture.code).toBe('SALES_CLOSED_FOR_FIXED_SCHEDULE');
  });

  it('rejects sales on departed/cancelled trips and non-bookable statuses', () => {
    const now = parseLocalDeparture('2030-01-15', '10:00');
    const fixed = { mode: 'FIXED_SCHEDULE' as const, departureDate: '2030-01-15', scheduledTime: '12:00' };
    expect(evaluateTripSaleWindow({ trip: { ...fixed, status: 'IN_TRANSIT' }, route, now }).code).toBe('TRIP_ALREADY_DEPARTED');
    expect(evaluateTripSaleWindow({ trip: { ...fixed, status: 'COMPLETED' }, route, now }).code).toBe('TRIP_ALREADY_DEPARTED');
    expect(evaluateTripSaleWindow({ trip: { ...fixed, status: 'CANCELLED' }, route, now }).code).toBe('TRIP_CANCELLED');
    expect(evaluateTripSaleWindow({ trip: { ...fixed, status: 'FORMING' }, route, now }).code).toBe('TRIP_NOT_BOOKABLE');
    expect(evaluateTripSaleWindow({ trip: { ...fixed, status: 'SCHEDULED', scheduledTime: null }, route, now }).code).toBe('TRIP_NOT_BOOKABLE');

    const fill = { mode: 'FILL_CAPACITY' as const, departureDate: '2030-01-15', scheduledTime: null };
    expect(evaluateTripSaleWindow({ trip: { ...fill, status: 'FORMING' }, route, now }).allowed).toBe(true);
    expect(evaluateTripSaleWindow({ trip: { ...fill, status: 'BOARDING' }, route, now }).allowed).toBe(true);
    expect(evaluateTripSaleWindow({ trip: { ...fill, status: 'IN_TRANSIT' }, route, now }).code).toBe('TRIP_ALREADY_DEPARTED');
    expect(evaluateTripSaleWindow({ trip: { ...fill, status: 'COMPLETED' }, route, now }).code).toBe('TRIP_ALREADY_DEPARTED');
    expect(evaluateTripSaleWindow({ trip: { ...fill, status: 'SCHEDULED' }, route, now }).code).toBe('TRIP_NOT_BOOKABLE');
  });

  it('enforces fill-capacity dispatch threshold with OWNER-only force override', () => {
    const progress = getFillCapacityProgress({ occupiedSeatNumbers: [1, 2], totalSeats: 15, minPassengersToDepart: 3 });
    const trip = { mode: 'FILL_CAPACITY' as const, status: 'FORMING' as const };

    expect(evaluateFillCapacityDispatch({ trip, progress, actorRole: 'DISPATCHER', force: false }))
      .toMatchObject({ allowed: false, code: 'FILL_CAPACITY_THRESHOLD_NOT_REACHED' });
    expect(evaluateFillCapacityDispatch({ trip, progress, actorRole: 'DISPATCHER', force: true }))
      .toMatchObject({ allowed: false, code: 'FORBIDDEN_ROLE' });
    expect(evaluateFillCapacityDispatch({ trip, progress, actorRole: 'DRIVER', force: true }))
      .toMatchObject({ allowed: false, code: 'FORBIDDEN_ROLE' });
    expect(evaluateFillCapacityDispatch({ trip, progress, actorRole: 'OWNER', force: true }))
      .toMatchObject({ allowed: true, forced: true });

    const ready = getFillCapacityProgress({ occupiedSeatNumbers: [1, 2, 3], totalSeats: 15, minPassengersToDepart: 3 });
    expect(evaluateFillCapacityDispatch({ trip, progress: ready, actorRole: 'DISPATCHER', force: false }))
      .toMatchObject({ allowed: true, forced: false });
    expect(evaluateFillCapacityDispatch({ trip: { ...trip, status: 'IN_TRANSIT' }, progress: ready, actorRole: 'OWNER', force: true }))
      .toMatchObject({ allowed: false, code: 'TRIP_ALREADY_DEPARTED' });
  });
});
