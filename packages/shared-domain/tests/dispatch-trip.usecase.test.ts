import { beforeEach, describe, expect, it } from 'vitest';
import { DomainError } from '../src';
import {
  DISPATCHER_ID,
  OWNER_ID,
  TRIP_FILL_ID,
  TRIP_FIXED_ID,
  TENANT_ID,
  fillSaleInput,
  makeHarness,
  openDefaultShift,
  saleInput,
  type TestHarness,
} from './helpers';

async function expectDomainError(promise: Promise<unknown>, code: string): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
    return error as DomainError;
  }
  throw new Error(`Expected DomainError ${code}, but operation resolved`);
}

describe('DispatchTripUseCase (fill capacity + driver liquidation)', () => {
  let h: TestHarness;
  beforeEach(async () => {
    h = makeHarness();
    await openDefaultShift(h, 50000);
  });

  it('dispatches a ready FILL_CAPACITY trip and generates the driver settlement', async () => {
    await h.sellTicket.execute(fillSaleInput({ seatNumbers: [1] }));
    await h.sellTicket.execute(fillSaleInput({ seatNumbers: [2] }));
    await h.sellTicket.execute(fillSaleInput({ seatNumbers: [3] }));

    const result = await h.dispatchTrip.execute({
      tenantId: TENANT_ID,
      tripId: TRIP_FILL_ID,
      userId: DISPATCHER_ID,
      force: false,
      fuelExpenseCents: 1000,
      tollExpenseCents: 200,
      otherExpenseCents: 0,
    });

    expect(result.forced).toBe(false);
    expect(result.progress).toMatchObject({ occupiedSeats: 3, minPassengersToDepart: 3, isReadyToDepart: true });
    expect(result.trip.status).toBe('IN_TRANSIT');
    expect(result.trip.departedAt).toBe(h.now().toISOString());
    expect(result.liquidation).toMatchObject({
      tripId: TRIP_FILL_ID,
      grossIncomeCents: 15000,
      fuelExpenseCents: 1000,
      tollExpenseCents: 200,
      otherExpensesCents: 0,
      driverCommissionCents: 1500,
      commissionRateBps: 1000,
      netDeliveredCents: 12300,
    });
    expect(h.store.liquidations).toHaveLength(1);
    expect(h.store.trips.find((trip) => trip.id === TRIP_FILL_ID)?.status).toBe('IN_TRANSIT');
    expect(h.store.auditLogs.some((entry) => entry.action === 'trip.dispatched')).toBe(true);
    expect(h.events.some((event) => event.type === 'trip.dispatched')).toBe(true);

    // Cannot dispatch twice.
    await expectDomainError(
      h.dispatchTrip.execute({ tenantId: TENANT_ID, tripId: TRIP_FILL_ID, userId: OWNER_ID, force: false }),
      'TRIP_ALREADY_DEPARTED',
    );
  });

  it('blocks dispatch below threshold for dispatchers and only allows OWNER force', async () => {
    await h.sellTicket.execute(fillSaleInput({ seatNumbers: [1, 2] }));

    await expectDomainError(
      h.dispatchTrip.execute({ tenantId: TENANT_ID, tripId: TRIP_FILL_ID, userId: DISPATCHER_ID, force: false }),
      'FILL_CAPACITY_THRESHOLD_NOT_REACHED',
    );
    await expectDomainError(
      h.dispatchTrip.execute({ tenantId: TENANT_ID, tripId: TRIP_FILL_ID, userId: DISPATCHER_ID, force: true }),
      'FORBIDDEN_ROLE',
    );
    await expectDomainError(
      h.dispatchTrip.execute({ tenantId: TENANT_ID, tripId: TRIP_FILL_ID, userId: OWNER_ID, force: false }),
      'FILL_CAPACITY_THRESHOLD_NOT_REACHED',
    );
    expect(h.store.trips.find((trip) => trip.id === TRIP_FILL_ID)?.status).toBe('FORMING');

    const forced = await h.dispatchTrip.execute({
      tenantId: TENANT_ID,
      tripId: TRIP_FILL_ID,
      userId: OWNER_ID,
      force: true,
      fuelExpenseCents: 500,
    });
    expect(forced.forced).toBe(true);
    expect(forced.liquidation).toMatchObject({
      grossIncomeCents: 10000,
      driverCommissionCents: 1000,
      netDeliveredCents: 8500,
    });
    expect(h.store.auditLogs.some((entry) => entry.action === 'trip.dispatched_forced')).toBe(true);
  });

  it('dispatches fixed-schedule trips and computes commission from paid tickets only', async () => {
    await h.sellTicket.execute(saleInput({ seatNumbers: [3], cashReceivedCents: 2000 })); // paid 2000
    // Simulate an online pending ticket that should not count as revenue.
    await h.sellTicket.execute({
      tenantId: TENANT_ID,
      tripId: TRIP_FIXED_ID,
      seatNumbers: [4],
      originStopId: 'stop-s1',
      destinationStopId: 'stop-s2',
      passengerName: 'Cliente Pendiente Pago',
      passengerType: 'ADULT',
      paymentMethod: 'CONEKTA',
      saleChannel: 'WEB_PWA',
      idempotencyKey: 'pending-online-key-001',
    });

    const result = await h.dispatchTrip.execute({
      tenantId: TENANT_ID,
      tripId: TRIP_FIXED_ID,
      userId: DISPATCHER_ID,
      force: false,
      fuelExpenseCents: 100,
    });
    expect(result.forced).toBe(false);
    expect(result.liquidation.grossIncomeCents).toBe(2000);
    expect(result.liquidation.driverCommissionCents).toBe(200);
    expect(result.liquidation.netDeliveredCents).toBe(1700);
    // Pending ticket still counts as occupied seat for progress reporting.
    expect(result.progress.occupiedSeats).toBe(2);
  });
});
