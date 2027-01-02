import { describe, expect, it } from 'vitest';
import {
  buildCashShiftCsv,
  buildCashShiftReport,
  reconcileCashShift,
  summarizeShiftSales,
  type CashShift,
  type Ticket,
} from '../src';

function ticket(overrides: Partial<Ticket>): Ticket {
  return {
    id: 'ticket-1',
    tenantId: 't1',
    tripId: 'trip-1',
    branchId: 'branch-1',
    saleGroupId: 'sale-1',
    saleIdempotencyKey: 'key-1',
    cashShiftId: 'shift-1',
    folio: 'URB-2030-000001',
    seatNumber: 1,
    originStopId: 's0',
    destinationStopId: 's1',
    passengerName: 'Maria Hernandez',
    passengerPhone: null,
    passengerType: 'ADULT',
    priceCents: 2000,
    taxRateBps: 1600,
    taxCents: 276,
    paymentMethod: 'CASH',
    paymentStatus: 'PAID',
    saleChannel: 'POS_OFFLINE',
    status: 'ACTIVE',
    conflictFlag: false,
    qrToken: 'token',
    boardedAt: null,
    terminalId: 'TERM-01',
    createdByUserId: 'u1',
    createdAt: '2030-01-15T10:00:00.000Z',
    updatedAt: '2030-01-15T10:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

const openShift: CashShift = {
  id: 'shift-1',
  tenantId: 't1',
  branchId: 'branch-1',
  terminalId: 'TERM-01',
  userId: 'u1',
  openedAt: '2030-01-15T08:00:00.000Z',
  closedAt: null,
  openingCashCents: 50000,
  expectedCashCents: null,
  declaredCashCents: null,
  backupExported: false,
  notes: null,
  createdAt: '2030-01-15T08:00:00.000Z',
  updatedAt: '2030-01-15T08:00:00.000Z',
  deletedAt: null,
};

describe('cash shift reconciliation (X / Z reports)', () => {
  const tickets = [
    ticket({ id: 't1', priceCents: 2000, paymentMethod: 'CASH' }),
    ticket({ id: 't2', priceCents: 5000, paymentMethod: 'CASH', seatNumber: 2 }),
    ticket({ id: 't3', priceCents: 4200, paymentMethod: 'CARD_TERMINAL', seatNumber: 3 }),
    ticket({ id: 't4', priceCents: 3000, paymentMethod: 'CASH', paymentStatus: 'PENDING', seatNumber: 4 }),
    ticket({ id: 't5', priceCents: 2500, paymentMethod: 'CASH', status: 'CANCELLED', seatNumber: 5 }),
    ticket({ id: 't6', priceCents: 2500, paymentMethod: 'CASH', paymentStatus: 'REFUNDED', seatNumber: 6 }),
    ticket({ id: 't7', priceCents: 2500, paymentMethod: 'CASH', deletedAt: '2030-01-15T11:00:00.000Z', seatNumber: 7 }),
    ticket({ id: 't8', priceCents: 1500, paymentMethod: 'TRANSFER', seatNumber: 8 }),
  ];

  it('summarizes paid non-cancelled tickets by payment method', () => {
    const summary = summarizeShiftSales(tickets);
    expect(summary.ticketCount).toBe(4);
    expect(summary.totalSalesCents).toBe(12700);
    expect(summary.cashSalesCents).toBe(7000);
    expect(summary.byPaymentMethod.CASH).toEqual({ count: 2, totalCents: 7000 });
    expect(summary.byPaymentMethod.CARD_TERMINAL).toEqual({ count: 1, totalCents: 4200 });
    expect(summary.byPaymentMethod.TRANSFER).toEqual({ count: 1, totalCents: 1500 });
    expect(summary.byPaymentMethod.MERCADOPAGO).toEqual({ count: 0, totalCents: 0 });
    expect(summary.byPaymentMethod.CONEKTA).toEqual({ count: 0, totalCents: 0 });
  });

  it('reconciles expected cash = opening float + cash sales only', () => {
    expect(reconcileCashShift({ openingCashCents: 50000, cashSalesCents: 7000, declaredCashCents: 57000 })).toEqual({
      openingCashCents: 50000,
      cashSalesCents: 7000,
      expectedCashCents: 57000,
      declaredCashCents: 57000,
      differenceCents: 0,
      outcome: 'BALANCED',
    });
    expect(reconcileCashShift({ openingCashCents: 50000, cashSalesCents: 7000, declaredCashCents: 56500 })).toMatchObject({
      expectedCashCents: 57000,
      differenceCents: -500,
      outcome: 'SHORT',
    });
    expect(reconcileCashShift({ openingCashCents: 50000, cashSalesCents: 7000, declaredCashCents: 57100 })).toMatchObject({
      differenceCents: 100,
      outcome: 'OVER',
    });
  });

  it('rejects negative or fractional amounts', () => {
    expect(() => reconcileCashShift({ openingCashCents: -1, cashSalesCents: 0, declaredCashCents: 0 })).toThrow();
    expect(() => reconcileCashShift({ openingCashCents: 0, cashSalesCents: 10.5, declaredCashCents: 0 })).toThrow();
  });

  it('builds X report without reconciliation and Z report with persisted arqueo', () => {
    const xReport = buildCashShiftReport(openShift, tickets);
    expect(xReport.reconciliation).toBeNull();
    expect(xReport.summary.cashSalesCents).toBe(7000);

    const closedShift: CashShift = {
      ...openShift,
      closedAt: '2030-01-15T20:00:00.000Z',
      expectedCashCents: 57000,
      declaredCashCents: 56800,
      notes: 'Faltante de cambio',
    };
    const zReport = buildCashShiftReport(closedShift, tickets);
    expect(zReport.reconciliation).toMatchObject({
      expectedCashCents: 57000,
      declaredCashCents: 56800,
      differenceCents: -200,
      outcome: 'SHORT',
    });
  });

  it('rejects tampered persisted expected cash', () => {
    const tampered: CashShift = {
      ...openShift,
      closedAt: '2030-01-15T20:00:00.000Z',
      expectedCashCents: 99999,
      declaredCashCents: 57000,
    };
    expect(() => buildCashShiftReport(tampered, tickets)).toThrowError(/does not match/);
  });

  it('exports CSV with summary and neutralizes formula injection', () => {
    const malicious = ticket({ id: 't9', folio: '=cmd|calc', passengerName: '+SUM(A1:A2)', priceCents: 100, paymentMethod: 'CASH' });
    const report = buildCashShiftReport(
      { ...openShift, closedAt: '2030-01-15T20:00:00.000Z', expectedCashCents: 57100, declaredCashCents: 57100 },
      [...tickets, malicious],
    );
    const csv = buildCashShiftCsv(report);
    expect(csv).toContain("'=cmd|calc");
    expect(csv).toContain("'+SUM(A1:A2)");
    expect(csv).toContain('resumen,outcome,BALANCED');
    expect(csv).toContain('metodo,CASH,3,7100');
    expect(csv.split('\r\n')[0]).toBe('tipo,campo,valor');
  });

  it('keeps numeric CSV cells (including negative differences) numeric', () => {
    const shift: CashShift = {
      ...openShift,
      closedAt: '2030-01-15T20:00:00.000Z',
      expectedCashCents: 56000,
      declaredCashCents: 55900,
    };
    const report = buildCashShiftReport(shift, [ticket({ priceCents: 6000, taxCents: 828 })]);
    const csv = buildCashShiftCsv(report);
    expect(csv).toContain('resumen,difference_cents,-100');
    expect(csv).not.toContain("'-100");
  });
});
