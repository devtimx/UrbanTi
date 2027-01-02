import { describe, expect, it } from 'vitest';
import { quoteFare, sumQuotes, type RouteFare, type RouteStop } from '../src';

function stop(id: string, order: number): RouteStop {
  return {
    id,
    tenantId: 't1',
    routeId: 'r1',
    branchId: null,
    stopName: id,
    stopOrder: order,
    estimatedMinutesFromOrigin: order * 20,
    createdAt: '2030-01-01T00:00:00.000Z',
    updatedAt: '2030-01-01T00:00:00.000Z',
    deletedAt: null,
  };
}

function fare(origin: string, destination: string, type: RouteFare['passengerType'], priceCents: number, taxRateBps: number): RouteFare {
  return {
    id: `${origin}-${destination}-${type}`,
    tenantId: 't1',
    routeId: 'r1',
    originStopId: origin,
    destinationStopId: destination,
    passengerType: type,
    priceCents,
    taxRateBps,
    createdAt: '2030-01-01T00:00:00.000Z',
    updatedAt: '2030-01-01T00:00:00.000Z',
    deletedAt: null,
  };
}

const stops = [stop('s3', 3), stop('s0', 0), stop('s2', 2), stop('s1', 1)]; // unsorted on purpose
const fares = [
  fare('s1', 's2', 'ADULT', 2000, 1600),
  fare('s1', 's2', 'CHILD', 1000, 1600),
  fare('s1', 's2', 'INAPAM', 1200, 1600),
  fare('s1', 's2', 'STUDENT', 1600, 1600),
  fare('s0', 's1', 'ADULT', 2500, 0),
  fare('s0', 's2', 'ADULT', 4200, 1600),
];

describe('fare matrix with passenger tiers and IVA', () => {
  it('quotes each Mexican fare tier with integer IVA breakdown', () => {
    const adult = quoteFare({ stops, fares, originStopId: 's1', destinationStopId: 's2', passengerType: 'ADULT' });
    expect(adult).toMatchObject({ totalCents: 2000, taxCents: 276, subtotalCents: 1724, taxRateBps: 1600 });

    const child = quoteFare({ stops, fares, originStopId: 's1', destinationStopId: 's2', passengerType: 'CHILD' });
    expect(child.priceCents).toBe(1000);
    expect(child.taxCents).toBe(138);

    const inapam = quoteFare({ stops, fares, originStopId: 's1', destinationStopId: 's2', passengerType: 'INAPAM' });
    expect(inapam.priceCents).toBe(1200);

    const student = quoteFare({ stops, fares, originStopId: 's1', destinationStopId: 's2', passengerType: 'STUDENT' });
    expect(student.priceCents).toBe(1600);
  });

  it('supports tax-exempt suburban segments (0 bps)', () => {
    const quote = quoteFare({ stops, fares, originStopId: 's0', destinationStopId: 's1', passengerType: 'ADULT' });
    expect(quote).toMatchObject({ priceCents: 2500, taxCents: 0, subtotalCents: 2500 });
  });

  it('throws FARE_NOT_FOUND for missing tier/direction', () => {
    expect(() => quoteFare({ stops, fares, originStopId: 's1', destinationStopId: 's2', passengerType: 'STUDENT' })).not.toThrow();
    expect(() => quoteFare({ stops, fares, originStopId: 's2', destinationStopId: 's1', passengerType: 'ADULT' })).toThrowError(/valid route segment/);
    expect(() => quoteFare({ stops, fares, originStopId: 's2', destinationStopId: 's3', passengerType: 'ADULT' })).toThrowError(/No fare configured/);
    expect(() => quoteFare({ stops, fares, originStopId: 's1', destinationStopId: 's2', passengerType: 'INAPAM' })).not.toThrow();
    expect(() => quoteFare({ stops, fares, originStopId: 's0', destinationStopId: 's2', passengerType: 'CHILD' })).toThrowError(/No fare/);
  });

  it('rejects unknown stops with INVALID_SEGMENT', () => {
    expect(() => quoteFare({ stops, fares, originStopId: 'nope', destinationStopId: 's2', passengerType: 'ADULT' })).toThrowError(/does not belong/);
  });

  it('sums quotes without floating point', () => {
    const q1 = quoteFare({ stops, fares, originStopId: 's1', destinationStopId: 's2', passengerType: 'ADULT' });
    const q2 = quoteFare({ stops, fares, originStopId: 's0', destinationStopId: 's2', passengerType: 'ADULT' });
    expect(sumQuotes([q1, q2, q1])).toEqual({ totalCents: 8200, taxCents: 1131, subtotalCents: 7069 });
  });
});
