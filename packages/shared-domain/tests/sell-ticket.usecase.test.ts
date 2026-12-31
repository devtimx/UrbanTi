import { beforeEach, describe, expect, it } from 'vitest';
import { DomainError, countOccupiedSeats, verifyTicketQrToken } from '../src';
import {
  DISPATCHER_ID,
  DRIVER_ID,
  INACTIVE_USER_ID,
  OTHER_TENANT_ID,
  OWNER_ID,
  STOP_S0,
  STOP_S1,
  STOP_S2,
  STOP_S3,
  TENANT_ID,
  TERMINAL_ID,
  TRIP_FILL_ID,
  TRIP_FIXED_ID,
  fillSaleInput,
  makeHarness,
  newIdempotencyKey,
  openDefaultShift,
  saleInput,
  sellTickets,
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

describe('SellTicketUseCase (offline POS)', () => {
  let h: TestHarness;
  beforeEach(async () => {
    h = makeHarness();
    await openDefaultShift(h);
  });

  it('sells an intermediate segment with cash, folio, QR and audit trail', async () => {
    const result = await h.sellTicket.execute(saleInput({ cashReceivedCents: 5000 }));
    expect(result.replayed).toBe(false);
    expect(result.totalCents).toBe(2000);
    expect(result.taxCents).toBe(276);
    expect(result.subtotalCents).toBe(1724);
    expect(result.changeCents).toBe(3000);
    expect(result.seatNumbers).toEqual([3]);
    expect(result.tripStatus).toBe('SCHEDULED');

    const [ticket] = result.tickets;
    expect(ticket).toMatchObject({
      folio: 'URB-TERM-01-2030-000001',
      seatNumber: 3,
      originStopId: STOP_S1,
      destinationStopId: STOP_S2,
      passengerName: 'Maria Guadalupe Hernandez',
      passengerType: 'ADULT',
      priceCents: 2000,
      taxRateBps: 1600,
      taxCents: 276,
      paymentMethod: 'CASH',
      paymentStatus: 'PAID',
      saleChannel: 'POS_OFFLINE',
      status: 'ACTIVE',
      createdByUserId: DISPATCHER_ID,
      terminalId: TERMINAL_ID,
    });
    expect(ticket?.cashShiftId).toBe(result.shiftId);

    const payload = await verifyTicketQrToken(ticket!.qrToken, h.qr);
    expect(payload).toMatchObject({
      v: 1,
      tid: TENANT_ID,
      tk: ticket!.id,
      tr: TRIP_FIXED_ID,
      sn: 3,
      os: STOP_S1,
      ds: STOP_S2,
      folio: 'URB-TERM-01-2030-000001',
    });
    expect(ticket!.qrToken.startsWith('URBT1.')).toBe(true);

    const audit = h.store.auditLogs.find((entry) => entry.action === 'ticket.sold');
    expect(audit).toMatchObject({ entityId: ticket!.id, actorUserId: DISPATCHER_ID });
    expect(JSON.parse(audit!.metadataJson)).toMatchObject({ folio: 'URB-TERM-01-2030-000001', totalCents: 2000 });
    expect(h.events.some((event) => event.type === 'ticket.sold')).toBe(true);
  });

  it('allows reusing the same seat on consecutive legs and rejects overlaps', async () => {
    await sellTickets(h, { seatNumbers: [3], originStopId: STOP_S1, destinationStopId: STOP_S2 });
    // Adjacent earlier leg: [P0,P1) does not overlap [P1,P2)
    const earlier = await h.sellTicket.execute(
      saleInput({ seatNumbers: [3], originStopId: STOP_S0, destinationStopId: STOP_S1 }),
    );
    expect(earlier.tickets[0]?.folio).toBe('URB-TERM-01-2030-000002');
    // Adjacent later leg: [P2,P3) does not overlap earlier legs
    await h.sellTicket.execute(
      saleInput({ seatNumbers: [3], originStopId: STOP_S2, destinationStopId: STOP_S3 }),
    );
    // Overlapping: [P0,P2) overlaps [P0,P1) and [P1,P2)
    await expectDomainError(
      h.sellTicket.execute(saleInput({ seatNumbers: [3], originStopId: STOP_S0, destinationStopId: STOP_S2 })),
      'SEAT_NOT_AVAILABLE_FOR_SEGMENT',
    );
    // Overlapping: [P1,P3) overlaps [P1,P2) and [P2,P3)
    await expectDomainError(
      h.sellTicket.execute(saleInput({ seatNumbers: [3], originStopId: STOP_S1, destinationStopId: STOP_S3 })),
      'SEAT_NOT_AVAILABLE_FOR_SEGMENT',
    );
    // Full route overlaps everything
    await expectDomainError(
      h.sellTicket.execute(saleInput({ seatNumbers: [3], originStopId: STOP_S0, destinationStopId: STOP_S3 })),
      'SEAT_NOT_AVAILABLE_FOR_SEGMENT',
    );
    // Another seat for the whole route is still free
    const otherSeat = await h.sellTicket.execute(
      saleInput({ seatNumbers: [4], originStopId: STOP_S0, destinationStopId: STOP_S3, cashReceivedCents: 10000 }),
    );
    expect(otherSeat.totalCents).toBe(6000);
    expect(otherSeat.changeCents).toBe(4000);
  });

  it('sells multiple seats in one group with per-ticket tax rounding and single idempotency key', async () => {
    const key = newIdempotencyKey('group');
    const input = saleInput({ seatNumbers: [1, 2, 5], cashReceivedCents: 10000, idempotencyKey: key });
    const result = await h.sellTicket.execute(input);
    expect(result.tickets).toHaveLength(3);
    expect(new Set(result.tickets.map((t) => t.saleGroupId)).size).toBe(1);
    expect(result.tickets.map((t) => t.folio)).toEqual([
      'URB-TERM-01-2030-000001',
      'URB-TERM-01-2030-000002',
      'URB-TERM-01-2030-000003',
    ]);
    expect(result.totalCents).toBe(6000);
    expect(result.taxCents).toBe(828);
    expect(result.subtotalCents).toBe(5172);
    expect(result.changeCents).toBe(4000);

    // Replaying the same request returns identical tickets without new folios.
    const replay = await h.sellTicket.execute(input);
    expect(replay.replayed).toBe(true);
    expect(replay.tickets.map((t) => t.id)).toEqual(result.tickets.map((t) => t.id));
    expect(h.store.tickets).toHaveLength(3);

    // Reusing the key with different payload is rejected.
    await expectDomainError(
      h.sellTicket.execute({ ...input, seatNumbers: [6], cashReceivedCents: 5000 }),
      'IDEMPOTENCY_KEY_CONFLICT',
    );
  });

  it('prevents concurrent double sale of the same seat (two terminals race)', async () => {
    const first = h.sellTicket.execute(saleInput({ seatNumbers: [7], idempotencyKey: newIdempotencyKey('a') }));
    const second = h.sellTicket.execute(saleInput({ seatNumbers: [7], idempotencyKey: newIdempotencyKey('b') }));
    const outcomes = await Promise.allSettled([first, second]);
    const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = (rejected[0] as PromiseRejectedResult).reason as DomainError;
    expect(reason.code).toBe('SEAT_NOT_AVAILABLE_FOR_SEGMENT');
    expect(h.store.tickets).toHaveLength(1);
  });

  it('requires an open cash shift and validates the operator', async () => {
    const closedOrMissing = await expectDomainError(
      h.sellTicket.execute(saleInput({ terminalId: 'TERM-UNKNOWN' })),
      'SHIFT_NOT_OPEN',
    );
    expect(closedOrMissing.code).toBe('SHIFT_NOT_OPEN');

    await expectDomainError(
      h.sellTicket.execute(saleInput({ operatorUserId: DRIVER_ID })),
      'FORBIDDEN_ROLE',
    );
    await expectDomainError(
      h.sellTicket.execute(saleInput({ operatorUserId: INACTIVE_USER_ID })),
      'USER_INACTIVE',
    );
    await expectDomainError(
      h.sellTicket.execute(saleInput({ operatorUserId: 'missing-user' })),
      'USER_NOT_FOUND',
    );

    // OWNER can also operate the POS.
    const ownerSale = await h.sellTicket.execute(saleInput({ operatorUserId: OWNER_ID }));
    expect(ownerSale.tickets).toHaveLength(1);
  });

  it('enforces tenant isolation on trips and users', async () => {
    await expectDomainError(
      h.sellTicket.execute(saleInput({ tenantId: OTHER_TENANT_ID })),
      'TRIP_NOT_FOUND',
    );
    await expectDomainError(
      h.sellTicket.execute(saleInput({ tenantId: OTHER_TENANT_ID, tripId: TRIP_FIXED_ID })),
      'TRIP_NOT_FOUND',
    );
  });

  it('validates cash amount and form inputs', async () => {
    await expectDomainError(
      h.sellTicket.execute(saleInput({ cashReceivedCents: 1999 })),
      'INVALID_PAYMENT_AMOUNT',
    );
    await expectDomainError(
      h.sellTicket.execute(saleInput({ passengerName: 'Ana' })),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      h.sellTicket.execute(saleInput({ seatNumbers: [3, 3] })),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      h.sellTicket.execute(saleInput({ seatNumbers: [99] })),
      'SEAT_NOT_FOUND',
    );
    await expectDomainError(
      h.sellTicket.execute(saleInput({ originStopId: STOP_S0, destinationStopId: STOP_S0 })),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      h.sellTicket.execute(saleInput({ destinationStopId: 'stop-unknown' })),
      'INVALID_SEGMENT',
    );
    await expectDomainError(
      h.sellTicket.execute(saleInput({ terminalId: 'caja 01' })),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      h.openShift.execute({
        tenantId: TENANT_ID,
        terminalId: 'terminal-demasiado-largo',
        userId: DISPATCHER_ID,
        openingCashCents: 0,
      }),
      'VALIDATION_ERROR',
    );
  });

  it('closes sales for FIXED_SCHEDULE at cutoff minutes before departure', async () => {
    h.setNow(new Date(2030, 0, 15, 11, 44, 59));
    const ok = await h.sellTicket.execute(saleInput({ seatNumbers: [2], cashReceivedCents: 2000 }));
    expect(ok.tickets).toHaveLength(1);

    h.setNow(new Date(2030, 0, 15, 11, 45, 0));
    await expectDomainError(
      h.sellTicket.execute(saleInput({ seatNumbers: [1], cashReceivedCents: 2000 })),
      'SALES_CLOSED_FOR_FIXED_SCHEDULE',
    );

    h.setNow(new Date(2030, 0, 15, 12, 30, 0));
    await expectDomainError(
      h.sellTicket.execute(saleInput({ seatNumbers: [1], cashReceivedCents: 2000 })),
      'SALES_CLOSED_FOR_FIXED_SCHEDULE',
    );
  });

  it('moves FILL_CAPACITY trips FORMING -> BOARDING exactly at threshold', async () => {
    const first = await h.sellTicket.execute(fillSaleInput({ seatNumbers: [1] }));
    expect(first.tripStatus).toBe('FORMING');
    const second = await h.sellTicket.execute(fillSaleInput({ seatNumbers: [2, 3] }));
    expect(second.tripStatus).toBe('BOARDING');
    expect(h.store.trips.find((trip) => trip.id === TRIP_FILL_ID)?.status).toBe('BOARDING');
    expect(h.events.filter((event) => event.type === 'trip.ready_to_depart')).toHaveLength(1);
    const tripTickets = h.store.tickets.filter((ticket) => ticket.tripId === TRIP_FILL_ID);
    expect(countOccupiedSeats(tripTickets)).toBe(3);

    // Intermediate stop sales are not allowed on this route.
    await expectDomainError(
      h.sellTicket.execute(fillSaleInput({ seatNumbers: [4], originStopId: 'stop-f0', destinationStopId: 'stop-f0' })),
      'VALIDATION_ERROR',
    );
  });

  it('rejects sales once the fill-capacity trip is in transit', async () => {
    const trip = h.store.trips.find((row) => row.id === TRIP_FILL_ID)!;
    trip.status = 'IN_TRANSIT';
    await expectDomainError(
      h.sellTicket.execute(fillSaleInput({ seatNumbers: [1] })),
      'TRIP_ALREADY_DEPARTED',
    );
  });

  it('creates PENDING tickets without cash shift for online channels', async () => {
    const result = await h.sellTicket.execute({
      tenantId: TENANT_ID,
      tripId: TRIP_FIXED_ID,
      seatNumbers: [6],
      originStopId: STOP_S1,
      destinationStopId: STOP_S2,
      passengerName: 'Pedro Online Pasajero',
      passengerType: 'ADULT',
      paymentMethod: 'MERCADOPAGO',
      saleChannel: 'WEB_PWA',
      idempotencyKey: newIdempotencyKey('online'),
    });
    expect(result.tickets[0]).toMatchObject({
      folio: 'URB-WEB-2030-000001',
      paymentStatus: 'PENDING',
      paymentMethod: 'MERCADOPAGO',
      saleChannel: 'WEB_PWA',
      cashShiftId: null,
      createdByUserId: null,
      status: 'ACTIVE',
    });
    expect(result.changeCents).toBe(0);
    expect(result.shiftId).toBeNull();
    // Pending tickets still block the seat.
    await expectDomainError(
      h.sellTicket.execute(saleInput({ seatNumbers: [6], cashReceivedCents: 5000 })),
      'SEAT_NOT_AVAILABLE_FOR_SEGMENT',
    );
  });

  it('isolates folio sequences per terminal so offline terminals never collide when syncing', async () => {
    const otherTerminal = 'CAJA-02';
    await h.openShift.execute({
      tenantId: TENANT_ID,
      terminalId: otherTerminal,
      userId: DISPATCHER_ID,
      openingCashCents: 0,
    });
    const first = await h.sellTicket.execute(
      saleInput({ seatNumbers: [1], terminalId: TERMINAL_ID, cashReceivedCents: 10000 }),
    );
    const second = await h.sellTicket.execute(
      saleInput({ seatNumbers: [2], terminalId: otherTerminal, cashReceivedCents: 10000 }),
    );
    const third = await h.sellTicket.execute(
      saleInput({ seatNumbers: [4], terminalId: TERMINAL_ID, cashReceivedCents: 10000 }),
    );
    expect(first.tickets[0]?.folio).toBe('URB-TERM-01-2030-000001');
    expect(second.tickets[0]?.folio).toBe('URB-CAJA-02-2030-000001');
    expect(third.tickets[0]?.folio).toBe('URB-TERM-01-2030-000002');
    expect(new Set([first, second, third].map((sale) => sale.tickets[0]!.folio)).size).toBe(3);
  });
});
