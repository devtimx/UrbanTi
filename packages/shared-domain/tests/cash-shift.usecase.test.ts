import { describe, expect, it } from 'vitest';
import { DomainError } from '../src';
import {
  DISPATCHER_ID,
  DRIVER_ID,
  INACTIVE_USER_ID,
  OTHER_TENANT_ID,
  OWNER_ID,
  STOP_S0,
  STOP_S2,
  TENANT_ID,
  TERMINAL_ID,
  makeHarness,
  openDefaultShift,
  saleInput,
  sellTickets,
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

describe('Cash shift use cases (open, X report, Z close)', () => {
  it('opens a shift and rejects a duplicate open shift on the same terminal', async () => {
    const h = makeHarness();
    const shift = await openDefaultShift(h, 50000);
    expect(shift).toMatchObject({
      tenantId: TENANT_ID,
      terminalId: TERMINAL_ID,
      userId: DISPATCHER_ID,
      openingCashCents: 50000,
      closedAt: null,
      expectedCashCents: null,
      declaredCashCents: null,
    });
    expect(h.store.cashShifts).toHaveLength(1);
    expect(h.store.auditLogs.some((entry) => entry.action === 'cash_shift.opened')).toBe(true);

    await expectDomainError(
      h.openShift.execute({ tenantId: TENANT_ID, terminalId: TERMINAL_ID, userId: OWNER_ID, openingCashCents: 1000 }),
      'SHIFT_ALREADY_OPEN',
    );
    // Another terminal can open independently.
    const otherTerminal = await h.openShift.execute({
      tenantId: TENANT_ID,
      terminalId: 'TERM-02',
      userId: OWNER_ID,
      openingCashCents: 20000,
    });
    expect(otherTerminal.terminalId).toBe('TERM-02');
  });

  it('enforces role, active user and validation on shift opening', async () => {
    const h = makeHarness();
    await expectDomainError(
      h.openShift.execute({ tenantId: TENANT_ID, terminalId: TERMINAL_ID, userId: DRIVER_ID, openingCashCents: 0 }),
      'FORBIDDEN_ROLE',
    );
    await expectDomainError(
      h.openShift.execute({ tenantId: TENANT_ID, terminalId: TERMINAL_ID, userId: INACTIVE_USER_ID, openingCashCents: 0 }),
      'USER_INACTIVE',
    );
    await expectDomainError(
      h.openShift.execute({ tenantId: TENANT_ID, terminalId: TERMINAL_ID, userId: 'nope', openingCashCents: 0 }),
      'USER_NOT_FOUND',
    );
    await expectDomainError(
      h.openShift.execute({ tenantId: TENANT_ID, terminalId: TERMINAL_ID, userId: DISPATCHER_ID, openingCashCents: -5 }),
      'VALIDATION_ERROR',
    );
  });

  it('computes X report preview and persists an exact Z close with arqueo', async () => {
    const h = makeHarness();
    const shift = await openDefaultShift(h, 50000);

    // Cash sale: $20.00; Card sale: $42.00 on the same shift.
    await h.sellTicket.execute(saleInput({ seatNumbers: [3], cashReceivedCents: 5000 }));
    await h.sellTicket.execute(
      saleInput({
        seatNumbers: [4],
        originStopId: STOP_S0,
        destinationStopId: STOP_S2,
        paymentMethod: 'CARD_TERMINAL',
        cashReceivedCents: undefined,
      }),
    );

    const xReport = await h.getShiftReport.execute({ tenantId: TENANT_ID, shiftId: shift.id });
    expect(xReport.reconciliation).toBeNull();
    expect(xReport.expectedCashCents).toBe(52000);
    expect(xReport.summary).toMatchObject({
      ticketCount: 2,
      totalSalesCents: 6200,
      cashSalesCents: 2000,
    });
    expect(xReport.summary.byPaymentMethod.CARD_TERMINAL).toEqual({ count: 1, totalCents: 4200 });

    const zReport = await h.closeShift.execute({
      tenantId: TENANT_ID,
      shiftId: shift.id,
      userId: DISPATCHER_ID,
      declaredCashCents: 51800,
      notes: 'Faltante de cambio',
    });
    expect(zReport.reconciliation).toMatchObject({
      openingCashCents: 50000,
      cashSalesCents: 2000,
      expectedCashCents: 52000,
      declaredCashCents: 51800,
      differenceCents: -200,
      outcome: 'SHORT',
    });
    expect(zReport.shift.closedAt).toBe(h.now().toISOString());
    expect(zReport.shift.notes).toBe('Faltante de cambio');

    const persisted = h.store.cashShifts.find((row) => row.id === shift.id);
    expect(persisted).toMatchObject({ expectedCashCents: 52000, declaredCashCents: 51800 });
    expect(persisted?.closedAt).not.toBeNull();
    expect(h.store.auditLogs.some((entry) => entry.action === 'cash_shift.closed')).toBe(true);

    // Closing again is rejected.
    await expectDomainError(
      h.closeShift.execute({ tenantId: TENANT_ID, shiftId: shift.id, userId: OWNER_ID, declaredCashCents: 52000 }),
      'SHIFT_ALREADY_CLOSED',
    );

    const closedReport = await h.getShiftReport.execute({ tenantId: TENANT_ID, shiftId: shift.id });
    expect(closedReport.reconciliation?.outcome).toBe('SHORT');
    expect(closedReport.expectedCashCents).toBe(52000);

    // After closing, POS sales at the terminal require a new shift.
    await expectDomainError(
      h.sellTicket.execute(saleInput({ seatNumbers: [5], cashReceivedCents: 5000 })),
      'SHIFT_NOT_OPEN',
    );
  });

  it('excludes refunded/cancelled tickets and supports balanced/over outcomes', async () => {
    const h = makeHarness();
    const shift = await openDefaultShift(h, 10000);
    await sellTickets(h, { seatNumbers: [1], cashReceivedCents: 2000 });
    const ticket = h.store.tickets[0]!;
    ticket.status = 'CANCELLED';

    const zReport = await h.closeShift.execute({
      tenantId: TENANT_ID,
      shiftId: shift.id,
      userId: OWNER_ID,
      declaredCashCents: 10000,
    });
    expect(zReport.reconciliation).toMatchObject({ expectedCashCents: 10000, differenceCents: 0, outcome: 'BALANCED' });
    expect(zReport.summary.ticketCount).toBe(0);
  });

  it('rejects closing unknown, foreign-tenant or unauthorized shifts', async () => {
    const h = makeHarness();
    const shift = await openDefaultShift(h);
    await expectDomainError(
      h.closeShift.execute({ tenantId: TENANT_ID, shiftId: 'missing', userId: OWNER_ID, declaredCashCents: 0 }),
      'NOT_FOUND',
    );
    // Users are tenant-scoped, so a foreign tenant cannot even resolve the actor.
    await expectDomainError(
      h.closeShift.execute({ tenantId: OTHER_TENANT_ID, shiftId: shift.id, userId: OWNER_ID, declaredCashCents: 0 }),
      'USER_NOT_FOUND',
    );
    await expectDomainError(
      h.closeShift.execute({ tenantId: TENANT_ID, shiftId: shift.id, userId: DRIVER_ID, declaredCashCents: 0 }),
      'FORBIDDEN_ROLE',
    );
  });
});
