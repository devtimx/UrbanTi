import { DomainError } from './errors';
import type { AppErrorCode } from './errors';
import { assertIntegerInRange } from './money';
import type { Route, Ticket, Trip, TripStatus, UserRole } from './types';

export interface FillCapacityProgress {
  occupiedSeats: number;
  totalSeats: number;
  minPassengersToDepart: number;
  remainingToDepart: number;
  isReadyToDepart: boolean;
}

/** Counts distinct occupied seats among blocking tickets for capacity purposes. */
export function countOccupiedSeats(
  tickets: readonly Pick<Ticket, 'seatNumber' | 'status' | 'paymentStatus' | 'deletedAt'>[],
): number {
  const seats = new Set<number>();
  for (const ticket of tickets) {
    if (ticket.deletedAt) continue;
    if (ticket.paymentStatus === 'REFUNDED') continue;
    if (ticket.status === 'CANCELLED' || ticket.status === 'REQUIRES_REASSIGNMENT') continue;
    seats.add(ticket.seatNumber);
  }
  return seats.size;
}

export function getFillCapacityProgress(input: {
  occupiedSeatNumbers: Iterable<number>;
  totalSeats: number;
  minPassengersToDepart: number;
}): FillCapacityProgress {
  assertIntegerInRange(input.totalSeats, 1, 200, 'totalSeats');
  assertIntegerInRange(input.minPassengersToDepart, 1, input.totalSeats, 'minPassengersToDepart');
  const occupiedSeats = new Set(input.occupiedSeatNumbers).size;
  const isReadyToDepart = occupiedSeats >= input.minPassengersToDepart;
  return {
    occupiedSeats,
    totalSeats: input.totalSeats,
    minPassengersToDepart: input.minPassengersToDepart,
    remainingToDepart: Math.max(0, input.minPassengersToDepart - occupiedSeats),
    isReadyToDepart,
  };
}

/** FILL_CAPACITY trips move FORMING -> BOARDING when the threshold is reached. */
export function nextFillCapacityStatus(progress: FillCapacityProgress, currentStatus: TripStatus): TripStatus {
  if (currentStatus === 'FORMING' && progress.isReadyToDepart) return 'BOARDING';
  return currentStatus;
}

/** Parses local wall-clock date/time ("YYYY-MM-DD", "HH:mm") as a local Date. */
export function parseLocalDeparture(departureDate: string, scheduledTime: string): Date {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(departureDate);
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(scheduledTime);
  if (!dateMatch || !timeMatch) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid departure date or scheduled time format', {
      departureDate,
      scheduledTime,
    });
  }
  const [, y, m, d] = dateMatch;
  const [, hh, mm] = timeMatch;
  const date = new Date(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), 0, 0);
  if (Number.isNaN(date.getTime())) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid departure date or scheduled time');
  }
  return date;
}

export interface TripSaleWindow {
  allowed: boolean;
  code?: AppErrorCode;
  message?: string;
  salesCloseAt: Date | null;
  minutesToDeparture: number | null;
}

/**
 * Determines whether a trip can still sell tickets at `now`.
 * FIXED_SCHEDULE closes sales `cutoffMinutes` before departure.
 * FILL_CAPACITY allows sales while FORMING or BOARDING.
 */
export function evaluateTripSaleWindow(input: {
  trip: Pick<Trip, 'mode' | 'status' | 'departureDate' | 'scheduledTime'>;
  route: Pick<Route, 'fixedScheduleCutoffMinutes'>;
  now: Date;
}): TripSaleWindow {
  const { trip, route, now } = input;

  if (trip.status === 'CANCELLED') {
    return { allowed: false, code: 'TRIP_CANCELLED', message: 'Trip has been cancelled', salesCloseAt: null, minutesToDeparture: null };
  }
  if (trip.status === 'IN_TRANSIT' || trip.status === 'COMPLETED') {
    return { allowed: false, code: 'TRIP_ALREADY_DEPARTED', message: 'Trip has already departed', salesCloseAt: null, minutesToDeparture: null };
  }

  if (trip.mode === 'FIXED_SCHEDULE') {
    if (!trip.scheduledTime) {
      return { allowed: false, code: 'TRIP_NOT_BOOKABLE', message: 'Fixed-schedule trip has no scheduled time', salesCloseAt: null, minutesToDeparture: null };
    }
    const departure = parseLocalDeparture(trip.departureDate, trip.scheduledTime);
    const cutoff = new Date(departure.getTime() - route.fixedScheduleCutoffMinutes * 60_000);
    const minutesToDeparture = Math.floor((departure.getTime() - now.getTime()) / 60_000);
    if (now.getTime() >= cutoff.getTime()) {
      return {
        allowed: false,
        code: 'SALES_CLOSED_FOR_FIXED_SCHEDULE',
        message: 'Ticket sales are closed for this fixed-schedule trip',
        salesCloseAt: cutoff,
        minutesToDeparture,
      };
    }
    if (trip.status !== 'SCHEDULED' && trip.status !== 'BOARDING') {
      return { allowed: false, code: 'TRIP_NOT_BOOKABLE', message: 'Trip status does not allow sales', salesCloseAt: cutoff, minutesToDeparture };
    }
    return { allowed: true, salesCloseAt: cutoff, minutesToDeparture };
  }

  if (trip.status !== 'FORMING' && trip.status !== 'BOARDING') {
    return { allowed: false, code: 'TRIP_NOT_BOOKABLE', message: 'Fill-capacity trip is not accepting sales', salesCloseAt: null, minutesToDeparture: null };
  }
  return { allowed: true, salesCloseAt: null, minutesToDeparture: null };
}

export interface DispatchDecision {
  allowed: boolean;
  forced: boolean;
  code?: AppErrorCode;
  message?: string;
}

export function evaluateFillCapacityDispatch(input: {
  trip: Pick<Trip, 'mode' | 'status'>;
  progress: FillCapacityProgress;
  actorRole: UserRole;
  force: boolean;
}): DispatchDecision {
  const { trip, progress, actorRole, force } = input;
  if (trip.status === 'IN_TRANSIT' || trip.status === 'COMPLETED') {
    return { allowed: false, forced: false, code: 'TRIP_ALREADY_DEPARTED', message: 'Trip has already departed' };
  }
  if (trip.status === 'CANCELLED') {
    return { allowed: false, forced: false, code: 'TRIP_CANCELLED', message: 'Trip is cancelled' };
  }
  if (trip.mode !== 'FILL_CAPACITY') {
    return { allowed: true, forced: false };
  }
  if (progress.isReadyToDepart) {
    return { allowed: true, forced: false };
  }
  if (!force) {
    return {
      allowed: false,
      forced: false,
      code: 'FILL_CAPACITY_THRESHOLD_NOT_REACHED',
      message: `Trip needs ${progress.remainingToDepart} more passenger(s) to depart`,
    };
  }
  // Forcing a departure below threshold is a supervisor/owner override.
  if (actorRole !== 'OWNER') {
    return {
      allowed: false,
      forced: false,
      code: 'FORBIDDEN_ROLE',
      message: 'Only an OWNER can force a fill-capacity departure below threshold',
    };
  }
  return { allowed: true, forced: true };
}
