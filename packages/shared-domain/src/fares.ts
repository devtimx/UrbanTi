import { DomainError } from './errors';
import { calculateFareBreakdown, assertIntegerInRange } from './money';
import type { FareBreakdown } from './money';
import { assertValidSegment, orderStopsByStopOrder } from './segment';
import type { PassengerType, RouteFare, RouteStop } from './types';

export interface FareQuote extends FareBreakdown {
  originStopId: string;
  destinationStopId: string;
  passengerType: PassengerType;
  priceCents: number;
}

export interface QuoteFareInput {
  stops: readonly RouteStop[];
  fares: readonly RouteFare[];
  originStopId: string;
  destinationStopId: string;
  passengerType: PassengerType;
}

/**
 * Resolves the origin/destination indices and applies the configured fare
 * matrix for the passenger tier (ADULT, CHILD, INAPAM, STUDENT).
 */
export function quoteFare(input: QuoteFareInput): FareQuote {
  const ordered = orderStopsByStopOrder(input.stops);
  const originIndex = ordered.findIndex((stop) => stop.id === input.originStopId);
  const destinationIndex = ordered.findIndex((stop) => stop.id === input.destinationStopId);
  if (originIndex === -1 || destinationIndex === -1) {
    throw new DomainError('INVALID_SEGMENT', 'Origin or destination stop does not belong to the route', {
      originStopId: input.originStopId,
      destinationStopId: input.destinationStopId,
    });
  }
  assertValidSegment(ordered.length, originIndex, destinationIndex);

  const fare = input.fares.find(
    (candidate) =>
      candidate.originStopId === input.originStopId &&
      candidate.destinationStopId === input.destinationStopId &&
      candidate.passengerType === input.passengerType,
  );
  if (!fare) {
    throw new DomainError('FARE_NOT_FOUND', 'No fare configured for the selected segment and passenger type', {
      originStopId: input.originStopId,
      destinationStopId: input.destinationStopId,
      passengerType: input.passengerType,
    });
  }

  assertIntegerInRange(fare.priceCents, 0, Number.MAX_SAFE_INTEGER, 'priceCents');
  assertIntegerInRange(fare.taxRateBps, 0, 10000, 'taxRateBps');

  const breakdown = calculateFareBreakdown(fare.priceCents, fare.taxRateBps);
  return {
    ...breakdown,
    priceCents: fare.priceCents,
    originStopId: input.originStopId,
    destinationStopId: input.destinationStopId,
    passengerType: input.passengerType,
  };
}

export function sumQuotes(quotes: readonly FareQuote[]): { totalCents: number; taxCents: number; subtotalCents: number } {
  return quotes.reduce(
    (acc, quote) => ({
      totalCents: acc.totalCents + quote.totalCents,
      taxCents: acc.taxCents + quote.taxCents,
      subtotalCents: acc.subtotalCents + quote.subtotalCents,
    }),
    { totalCents: 0, taxCents: 0, subtotalCents: 0 },
  );
}
