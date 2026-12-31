import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INSURANCE_LEGEND,
  DEFAULT_PRIVACY_NOTICE,
  buildCashShiftCsv,
  buildTicketPrintLines,
  isDomainError,
  verifyTicketQrToken,
  type CashShiftReport,
  type TicketSaleResult,
} from '@urbanti/shared-domain';
import { toLocalDateString } from '@/infra/date';
import { loadTenant, loadTripBoard } from '@/db/queries';
import { seedDatabase, SEED_DRIVER_USER_ID, SEED_STOP_IDS, SEED_TRIP_FILL_ID, SEED_TRIP_FIXED_TOMORROW_ID } from '@/db/seed';
import { users } from '@/db/schema/sqlite';
import { buildTicketPrintData } from '@/hardware/printer/ticket-data';
import {
  TEST_SELL_BASE,
  createTestApp,
  openDefaultShift,
  SEED_DISPATCHER_ID,
  SEED_TENANT_ID,
} from './helpers';

async function expectDomainCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    if (!isDomainError(error)) throw error;
    expect(error.code).toBe(code);
    return;
  }
  throw new Error(`Expected DomainError ${code} but the operation resolved`);
}

describe('POS offline end-to-end (SQLite + Drizzle + shared domain)', () => {
  it('runs migrations and seed once, keeping the catalog idempotent', async () => {
    const app = await createTestApp();
    expect(app.seeded).toBe(true);
    const seededAgain = await seedDatabase(app.executor, app.db, { now: app.clock.now() });
    expect(seededAgain).toBe(false);
    const board = await loadTripBoard(app.db, SEED_TENANT_ID, '2030-01-15');
    expect(board.length).toBeGreaterThan(0);
    for (const item of board) {
      expect(item.stops.length).toBeGreaterThanOrEqual(2);
      expect(item.fares.length).toBeGreaterThan(0);
      expect(item.vehicle.seatLayout.seats.length).toBeGreaterThan(0);
    }
  });

  it('requires an open shift before selling at the POS', async () => {
    const app = await createTestApp();
    await expectDomainCode(
      app.sellTicket.execute({
        ...TEST_SELL_BASE,
        tripId: SEED_TRIP_FIXED_TOMORROW_ID,
        seatNumbers: [1],
        originStopId: SEED_STOP_IDS.s0,
        destinationStopId: SEED_STOP_IDS.s3,
        passengerType: 'ADULT',
        cashReceivedCents: 6000,
        idempotencyKey: app.newKey(),
      }),
      'SHIFT_NOT_OPEN',
    );
  });

  it('sells an intermediate-segment ticket offline, signs its QR and feeds the printed receipt', async () => {
    const app = await createTestApp();
    const shift = await openDefaultShift(app, 50_000);
    const sale = await app.sellTicket.execute({
      ...TEST_SELL_BASE,
      tripId: SEED_TRIP_FIXED_TOMORROW_ID,
      seatNumbers: [3],
      originStopId: SEED_STOP_IDS.s1, // Cointzio
      destinationStopId: SEED_STOP_IDS.s3, // Patzcuaro
      passengerType: 'STUDENT',
      cashReceivedCents: 10_000,
      idempotencyKey: app.newKey(),
    });

    // Adult [1,3] = 4000; STUDENT 80% = 3200; IVA 16% included = round(3200*1600/11600) = 441.
    expect(sale.totalCents).toBe(3200);
    expect(sale.taxCents).toBe(441);
    expect(sale.subtotalCents).toBe(2759);
    expect(sale.cashReceivedCents).toBe(10_000);
    expect(sale.changeCents).toBe(6800);
    expect(sale.shiftId).toBe(shift.id);
    expect(sale.replayed).toBe(false);
    expect(sale.tickets).toHaveLength(1);
    const ticket = sale.tickets[0]!;
    expect(ticket.folio).toBe('URB-CAJA-01-2030-000001');
    expect(ticket.seatNumber).toBe(3);
    expect(ticket.paymentStatus).toBe('PAID');
    expect(ticket.saleChannel).toBe('POS_OFFLINE');
    expect(ticket.cashShiftId).toBe(shift.id);
    expect(ticket.createdByUserId).toBe(SEED_DISPATCHER_ID);
    expect(ticket.originStopId).toBe(SEED_STOP_IDS.s1);
    expect(ticket.destinationStopId).toBe(SEED_STOP_IDS.s3);

    // QR token is verifiable offline with the device HMAC secret.
    const payload = await verifyTicketQrToken(ticket.qrToken, app.qrVerifier);
    expect(payload).toMatchObject({
      v: 1,
      tid: SEED_TENANT_ID,
      tk: ticket.id,
      tr: SEED_TRIP_FIXED_TOMORROW_ID,
      sn: 3,
      os: SEED_STOP_IDS.s1,
      ds: SEED_STOP_IDS.s3,
      folio: 'URB-CAJA-01-2030-000001',
    });

    // Receipt view model built from live SQLite read models carries QR + legal legends.
    const board = await loadTripBoard(app.db, SEED_TENANT_ID, '2030-01-16');
    const tripItem = board.find((item) => item.trip.id === SEED_TRIP_FIXED_TOMORROW_ID);
    expect(tripItem).toBeDefined();
    const tenant = await loadTenant(app.db, SEED_TENANT_ID);
    expect(tenant).not.toBeNull();
    const printData = buildTicketPrintData(ticket, {
      tenant: tenant!,
      trip: tripItem!.trip,
      vehicle: tripItem!.vehicle,
      stops: tripItem!.stops,
    });
    const lines = buildTicketPrintLines(printData).join('\n');
    expect(lines).toContain('URB-CAJA-01-2030-000001');
    expect(lines).toContain('Origen: Cointzio');
    expect(lines).toContain('Destino: Patzcuaro');
    expect(lines).toContain('Asiento: 3');
    expect(lines).toContain('Total: $32.00');
    expect(lines).toContain(DEFAULT_INSURANCE_LEGEND);
    expect(lines).toContain(DEFAULT_PRIVACY_NOTICE);
    expect(printData.qrToken).toBe(ticket.qrToken);
  });

  it('applies interval-overlap availability on live tickets: overlap rejected, adjacent leg allowed', async () => {
    const app = await createTestApp();
    await openDefaultShift(app);
    const base = {
      ...TEST_SELL_BASE,
      tripId: SEED_TRIP_FIXED_TOMORROW_ID,
      passengerType: 'ADULT' as const,
      cashReceivedCents: 10_000,
    };

    // Morelia -> Tiripetio [P0, P2) occupies seat 1.
    const first = await app.sellTicket.execute({
      ...base,
      seatNumbers: [1],
      originStopId: SEED_STOP_IDS.s0,
      destinationStopId: SEED_STOP_IDS.s2,
      idempotencyKey: app.newKey(),
    });
    expect(first.totalCents).toBe(4200);

    // Cointzio -> Patzcuaro [P1, P3) partially overlaps [P0, P2) => rejected.
    await expectDomainCode(
      app.sellTicket.execute({
        ...base,
        seatNumbers: [1],
        originStopId: SEED_STOP_IDS.s1,
        destinationStopId: SEED_STOP_IDS.s3,
        idempotencyKey: app.newKey(),
      }),
      'SEAT_NOT_AVAILABLE_FOR_SEGMENT',
    );

    // Tiripetio -> Patzcuaro [P2, P3) is adjacent to [P0, P2) => allowed on seat 1.
    const adjacent = await app.sellTicket.execute({
      ...base,
      seatNumbers: [1],
      originStopId: SEED_STOP_IDS.s2,
      destinationStopId: SEED_STOP_IDS.s3,
      idempotencyKey: app.newKey(),
    });
    expect(adjacent.seatNumbers).toEqual([1]);
    expect(adjacent.totalCents).toBe(2200);
    expect(adjacent.tickets[0]!.folio).toBe('URB-CAJA-01-2030-000002');

    // Cointzio -> Patzcuaro on seat 2 succeeds, then Morelia -> Cointzio [P0, P1) on seat 2 also succeeds.
    const seat2 = await app.sellTicket.execute({
      ...base,
      seatNumbers: [2],
      originStopId: SEED_STOP_IDS.s1,
      destinationStopId: SEED_STOP_IDS.s3,
      idempotencyKey: app.newKey(),
    });
    expect(seat2.totalCents).toBe(4000);
    const seat2Prefix = await app.sellTicket.execute({
      ...base,
      seatNumbers: [2],
      originStopId: SEED_STOP_IDS.s0,
      destinationStopId: SEED_STOP_IDS.s1,
      idempotencyKey: app.newKey(),
    });
    expect(seat2Prefix.totalCents).toBe(2500);
  });

  it('serializes concurrent sales of the same seat so only one ticket is issued', async () => {
    const app = await createTestApp();
    await openDefaultShift(app);
    const common = {
      ...TEST_SELL_BASE,
      tripId: SEED_TRIP_FIXED_TOMORROW_ID,
      seatNumbers: [2],
      originStopId: SEED_STOP_IDS.s0,
      destinationStopId: SEED_STOP_IDS.s3,
      passengerType: 'ADULT' as const,
      cashReceivedCents: 6000,
    };
    const results = await Promise.allSettled([
      app.sellTicket.execute({ ...common, idempotencyKey: app.newKey() }),
      app.sellTicket.execute({ ...common, idempotencyKey: app.newKey() }),
    ]);
    const fulfilled = results.filter((result): result is PromiseFulfilledResult<TicketSaleResult> => result.status === 'fulfilled');
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(isDomainError(rejected[0]!.reason)).toBe(true);
    expect((rejected[0]!.reason as { code: string }).code).toBe('SEAT_NOT_AVAILABLE_FOR_SEGMENT');

    const tickets = await app.uow.read((repos) => repos.tickets.listByTrip(SEED_TENANT_ID, SEED_TRIP_FIXED_TOMORROW_ID));
    expect(tickets).toHaveLength(1);
    expect(tickets[0]!.seatNumber).toBe(2);
  });

  it('replays identical idempotent requests and rejects conflicting reuse of the key', async () => {
    const app = await createTestApp();
    await openDefaultShift(app);
    const key = app.newKey();
    const input = {
      ...TEST_SELL_BASE,
      tripId: SEED_TRIP_FIXED_TOMORROW_ID,
      seatNumbers: [4],
      originStopId: SEED_STOP_IDS.s0,
      destinationStopId: SEED_STOP_IDS.s3,
      passengerType: 'ADULT' as const,
      cashReceivedCents: 6000,
      idempotencyKey: key,
    };
    const first = await app.sellTicket.execute(input);
    const replay = await app.sellTicket.execute(input);
    expect(first.replayed).toBe(false);
    expect(replay.replayed).toBe(true);
    expect(replay.tickets.map((ticket) => ticket.id)).toEqual(first.tickets.map((ticket) => ticket.id));
    expect(replay.totalCents).toBe(first.totalCents);

    const tickets = await app.uow.read((repos) => repos.tickets.listByTrip(SEED_TENANT_ID, SEED_TRIP_FIXED_TOMORROW_ID));
    expect(tickets).toHaveLength(1);
    expect(tickets[0]!.folio).toBe('URB-CAJA-01-2030-000001');

    await expectDomainCode(
      app.sellTicket.execute({ ...input, seatNumbers: [5] }),
      'IDEMPOTENCY_KEY_CONFLICT',
    );
  });

  it('fills a FILL_CAPACITY trip to its threshold (FORMING -> BOARDING) and then dispatches with liquidation', async () => {
    const app = await createTestApp();
    await openDefaultShift(app, 0);
    const sale = await app.sellTicket.execute({
      ...TEST_SELL_BASE,
      tripId: SEED_TRIP_FILL_ID,
      seatNumbers: [1, 2, 3, 4, 5, 6, 7, 8],
      originStopId: SEED_STOP_IDS.f0,
      destinationStopId: SEED_STOP_IDS.f1,
      passengerType: 'ADULT',
      cashReceivedCents: 40_000,
      idempotencyKey: app.newKey(),
    });
    expect(sale.totalCents).toBe(40_000);
    expect(sale.taxCents).toBe(0);
    expect(sale.tripStatus).toBe('BOARDING');
    expect(sale.tickets).toHaveLength(8);
    expect(new Set(sale.tickets.map((ticket) => ticket.folio)).size).toBe(8);

    const dispatch = await app.dispatchTrip.execute({
      tenantId: SEED_TENANT_ID,
      tripId: SEED_TRIP_FILL_ID,
      userId: SEED_DISPATCHER_ID,
      force: false,
    });
    expect(dispatch.trip.status).toBe('IN_TRANSIT');
    expect(dispatch.forced).toBe(false);
    expect(dispatch.liquidation.grossIncomeCents).toBe(40_000);
    expect(dispatch.liquidation.driverCommissionCents).toBe(4000); // 10% route commission
    expect(dispatch.liquidation.netDeliveredCents).toBe(36_000);

    await expectDomainCode(
      app.sellTicket.execute({
        ...TEST_SELL_BASE,
        tripId: SEED_TRIP_FILL_ID,
        seatNumbers: [9],
        originStopId: SEED_STOP_IDS.f0,
        destinationStopId: SEED_STOP_IDS.f1,
        passengerType: 'ADULT',
        cashReceivedCents: 5000,
        idempotencyKey: app.newKey(),
      }),
      'TRIP_ALREADY_DEPARTED',
    );
  });

  it('computes X/Z reports, closes the shift with arqueo, exports CSV and blocks further sales', async () => {
    const app = await createTestApp();
    const shift = await openDefaultShift(app, 50_000);
    const base = {
      ...TEST_SELL_BASE,
      tripId: SEED_TRIP_FIXED_TOMORROW_ID,
      originStopId: SEED_STOP_IDS.s0,
      destinationStopId: SEED_STOP_IDS.s3,
      passengerType: 'ADULT' as const,
    };
    await app.sellTicket.execute({
      ...base,
      seatNumbers: [1],
      paymentMethod: 'CASH',
      cashReceivedCents: 10_000,
      idempotencyKey: app.newKey(),
    });
    await app.sellTicket.execute({
      ...base,
      seatNumbers: [2],
      paymentMethod: 'CARD_TERMINAL',
      idempotencyKey: app.newKey(),
    });

    const xReport = await app.getCashShiftReport.execute({ tenantId: SEED_TENANT_ID, shiftId: shift.id });
    expect(xReport.reconciliation).toBeNull();
    expect(xReport.shift.closedAt).toBeNull();
    expect(xReport.expectedCashCents).toBe(56_000);
    expect(xReport.summary.ticketCount).toBe(2);
    expect(xReport.summary.totalSalesCents).toBe(12_000);
    expect(xReport.summary.cashSalesCents).toBe(6000);
    expect(xReport.summary.byPaymentMethod.CARD_TERMINAL).toEqual({ count: 1, totalCents: 6000 });
    expect(xReport.tickets).toHaveLength(2);

    const closed: CashShiftReport = await app.closeCashShift.execute({
      tenantId: SEED_TENANT_ID,
      shiftId: shift.id,
      userId: SEED_DISPATCHER_ID,
      declaredCashCents: 55_900,
      notes: 'Faltante de $1.00 en arqueo',
    });
    expect(closed.reconciliation).toMatchObject({
      openingCashCents: 50_000,
      cashSalesCents: 6000,
      expectedCashCents: 56_000,
      declaredCashCents: 55_900,
      differenceCents: -100,
      outcome: 'SHORT',
    });
    expect(closed.shift.closedAt).not.toBeNull();

    const zReport = await app.getCashShiftReport.execute({ tenantId: SEED_TENANT_ID, shiftId: shift.id });
    expect(zReport.reconciliation?.outcome).toBe('SHORT');
    expect(zReport.shift.notes).toBe('Faltante de $1.00 en arqueo');

    const csv = buildCashShiftCsv({
      shift: closed.shift,
      summary: closed.summary,
      reconciliation: closed.reconciliation,
      tickets: closed.tickets,
    });
    expect(csv).toContain('resumen,outcome,SHORT');
    expect(csv).toContain('resumen,expected_cash_cents,56000');
    expect(csv).toContain('resumen,difference_cents,-100');
    expect(csv).toContain('URB-CAJA-01-2030-000001');

    await expectDomainCode(
      app.closeCashShift.execute({
        tenantId: SEED_TENANT_ID,
        shiftId: shift.id,
        userId: SEED_DISPATCHER_ID,
        declaredCashCents: 56_000,
      }),
      'SHIFT_ALREADY_CLOSED',
    );
    await expectDomainCode(
      app.sellTicket.execute({
        ...base,
        seatNumbers: [3],
        paymentMethod: 'CASH',
        cashReceivedCents: 6000,
        idempotencyKey: app.newKey(),
      }),
      'SHIFT_NOT_OPEN',
    );

    // A new shift can be opened after closing; the closed shift's report remains immutable.
    const nextShift = await openDefaultShift(app, 20_000);
    expect(nextShift.id).not.toBe(shift.id);
  });

  it('enforces role authorization, active users, tenant isolation and audit trail', async () => {
    const app = await createTestApp();

    // Driver cannot open a cash shift.
    await expectDomainCode(
      app.openCashShift.execute({
        tenantId: SEED_TENANT_ID,
        terminalId: 'CAJA-01',
        userId: SEED_DRIVER_USER_ID,
        openingCashCents: 10_000,
      }),
      'FORBIDDEN_ROLE',
    );

    // Unknown tenant cannot touch the seeded tenant's cash shifts.
    await expectDomainCode(
      app.openCashShift.execute({
        tenantId: '01999999-0000-7000-8000-000000000999',
        terminalId: 'CAJA-01',
        userId: SEED_DISPATCHER_ID,
        openingCashCents: 10_000,
      }),
      'USER_NOT_FOUND',
    );

    const shift = await openDefaultShift(app);
    const sale = await app.sellTicket.execute({
      ...TEST_SELL_BASE,
      tripId: SEED_TRIP_FIXED_TOMORROW_ID,
      seatNumbers: [1],
      originStopId: SEED_STOP_IDS.s0,
      destinationStopId: SEED_STOP_IDS.s3,
      passengerType: 'ADULT',
      cashReceivedCents: 6000,
      idempotencyKey: app.newKey(),
    });
    const ticketId = sale.tickets[0]!.id;

    // Cross-tenant reads/writes return nothing, even with a valid ticket/trip id.
    const foreign = await app.uow.read(async (repos) => ({
      ticket: await repos.tickets.findById('01999999-0000-7000-8000-000000000999', ticketId),
      tickets: await repos.tickets.listByTrip('01999999-0000-7000-8000-000000000999', SEED_TRIP_FIXED_TOMORROW_ID),
      shifts: await repos.cashShifts.findById('01999999-0000-7000-8000-000000000999', shift.id),
    }));
    expect(foreign.ticket).toBeNull();
    expect(foreign.tickets).toEqual([]);
    expect(foreign.shifts).toBeNull();
    await expectDomainCode(
      app.sellTicket.execute({
        ...TEST_SELL_BASE,
        tenantId: '01999999-0000-7000-8000-000000000999',
        tripId: SEED_TRIP_FIXED_TOMORROW_ID,
        seatNumbers: [2],
        originStopId: SEED_STOP_IDS.s0,
        destinationStopId: SEED_STOP_IDS.s3,
        passengerType: 'ADULT',
        cashReceivedCents: 6000,
        idempotencyKey: app.newKey(),
      }),
      'TRIP_NOT_FOUND',
    );

    // Audit trail records shift opening and ticket sale with the acting user.
    const audits = await app.uow.read((repos) => repos.auditLogs.listByTenant(SEED_TENANT_ID, 20));
    expect(audits.map((entry) => entry.action)).toEqual(expect.arrayContaining(['cash_shift.opened', 'ticket.sold']));
    const soldAudit = audits.find((entry) => entry.action === 'ticket.sold');
    expect(soldAudit?.actorUserId).toBe(SEED_DISPATCHER_ID);
    expect(soldAudit?.entityId).toBe(ticketId);

    // Deactivating the operator takes effect immediately on the next operation.
    await app.db.update(users).set({ isActive: false }).where(eq(users.id, SEED_DISPATCHER_ID));
    await expectDomainCode(
      app.sellTicket.execute({
        ...TEST_SELL_BASE,
        tripId: SEED_TRIP_FIXED_TOMORROW_ID,
        seatNumbers: [2],
        originStopId: SEED_STOP_IDS.s0,
        destinationStopId: SEED_STOP_IDS.s3,
        passengerType: 'ADULT',
        cashReceivedCents: 6000,
        idempotencyKey: app.newKey(),
      }),
      'USER_INACTIVE',
    );

    // The device date used by the seed is stable for the fixed clock.
    expect(toLocalDateString(app.clock.now())).toBe('2030-01-15');
  });
});
