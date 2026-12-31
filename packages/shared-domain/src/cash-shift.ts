import { DomainError } from './errors';
import { assertCurrencyCents } from './money';
import { PAYMENT_METHODS } from './types';
import type { CashShift, PaymentMethod, Ticket } from './types';

export type ShiftOutcome = 'BALANCED' | 'OVER' | 'SHORT';

export interface PaymentMethodSummary {
  count: number;
  totalCents: number;
}

export interface ShiftSalesSummary {
  ticketCount: number;
  totalSalesCents: number;
  cashSalesCents: number;
  byPaymentMethod: Record<PaymentMethod, PaymentMethodSummary>;
}

type ShiftTicketLike = Pick<
  Ticket,
  'id' | 'folio' | 'priceCents' | 'paymentMethod' | 'paymentStatus' | 'status' | 'createdAt' | 'seatNumber' | 'passengerName' | 'deletedAt'
>;

function emptyBreakdown(): Record<PaymentMethod, PaymentMethodSummary> {
  return {
    CASH: { count: 0, totalCents: 0 },
    CARD_TERMINAL: { count: 0, totalCents: 0 },
    MERCADOPAGO: { count: 0, totalCents: 0 },
    CONEKTA: { count: 0, totalCents: 0 },
    TRANSFER: { count: 0, totalCents: 0 },
  };
}

/** Summarizes paid, non-cancelled tickets by payment method. */
export function summarizeShiftSales(tickets: readonly ShiftTicketLike[]): ShiftSalesSummary {
  const byPaymentMethod = emptyBreakdown();
  let ticketCount = 0;
  let totalSalesCents = 0;

  for (const ticket of tickets) {
    if (ticket.deletedAt) continue;
    if (ticket.paymentStatus !== 'PAID') continue;
    if (ticket.status === 'CANCELLED') continue;
    assertCurrencyCents(ticket.priceCents, 'priceCents');
    const bucket = byPaymentMethod[ticket.paymentMethod];
    bucket.count += 1;
    bucket.totalCents += ticket.priceCents;
    ticketCount += 1;
    totalSalesCents += ticket.priceCents;
  }

  return {
    ticketCount,
    totalSalesCents,
    cashSalesCents: byPaymentMethod.CASH.totalCents,
    byPaymentMethod,
  };
}

export interface CashShiftReconciliation {
  openingCashCents: number;
  cashSalesCents: number;
  expectedCashCents: number;
  declaredCashCents: number;
  differenceCents: number;
  outcome: ShiftOutcome;
}

/**
 * Cash drawer arqueo: expected cash = opening float + cash ticket sales.
 * Card/transfer sales never inflate expected cash; they still appear in totals.
 */
export function reconcileCashShift(input: {
  openingCashCents: number;
  cashSalesCents: number;
  declaredCashCents: number;
}): CashShiftReconciliation {
  assertCurrencyCents(input.openingCashCents, 'openingCashCents');
  assertCurrencyCents(input.cashSalesCents, 'cashSalesCents');
  assertCurrencyCents(input.declaredCashCents, 'declaredCashCents');
  const expectedCashCents = input.openingCashCents + input.cashSalesCents;
  const differenceCents = input.declaredCashCents - expectedCashCents;
  const outcome: ShiftOutcome = differenceCents === 0 ? 'BALANCED' : differenceCents > 0 ? 'OVER' : 'SHORT';
  return { ...input, expectedCashCents, differenceCents, outcome };
}

export interface CashShiftReport {
  shift: CashShift;
  summary: ShiftSalesSummary;
  reconciliation: CashShiftReconciliation | null;
  tickets: Ticket[];
}

/** Builds the X report (open shift) or Z report (closed shift with arqueo). */
export function buildCashShiftReport(shift: CashShift, tickets: readonly Ticket[]): CashShiftReport {
  const summary = summarizeShiftSales(tickets);
  let reconciliation: CashShiftReconciliation | null = null;
  if (shift.closedAt !== null && shift.expectedCashCents !== null && shift.declaredCashCents !== null) {
    reconciliation = reconcileCashShift({
      openingCashCents: shift.openingCashCents,
      cashSalesCents: summary.cashSalesCents,
      declaredCashCents: shift.declaredCashCents,
    });
    // Persisted expected amount must match the pure recalculation.
    if (shift.expectedCashCents !== reconciliation.expectedCashCents) {
      throw new DomainError('VALIDATION_ERROR', 'Persisted shift expected cash does not match its tickets', {
        expectedCashCents: shift.expectedCashCents,
        recalculated: reconciliation.expectedCashCents,
      });
    }
  }
  return { shift, summary, reconciliation, tickets: [...tickets] };
}

function csvCell(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? '' : String(value);
  // Neutralize spreadsheet formula injection for user-controlled text fields.
  // Numeric cells (counts, centavos, negative differences) stay numeric.
  const safe = typeof value === 'string' && /^[=+\-@]/.test(text) ? `'${text}` : text;
  if (/[",\r\n]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
  return safe;
}

export function buildCashShiftCsv(report: CashShiftReport): string {
  const { shift, summary, reconciliation, tickets } = report;
  const lines: string[] = [];
  lines.push(
    ['tipo', 'campo', 'valor'].map(csvCell).join(','),
  );
  const meta: Array<[string, string | number | null]> = [
    ['shift_id', shift.id],
    ['terminal_id', shift.terminalId],
    ['user_id', shift.userId],
    ['opened_at', shift.openedAt],
    ['closed_at', shift.closedAt],
    ['opening_cash_cents', shift.openingCashCents],
    ['expected_cash_cents', reconciliation?.expectedCashCents ?? shift.expectedCashCents ?? ''],
    ['declared_cash_cents', reconcileValue(shift, reconciliation)],
    ['difference_cents', reconciliation?.differenceCents ?? ''],
    ['outcome', reconciliation?.outcome ?? 'OPEN'],
    ['ticket_count', summary.ticketCount],
    ['total_sales_cents', summary.totalSalesCents],
  ];
  for (const [field, value] of meta) {
    lines.push(['resumen', field, value].map(csvCell).join(','));
  }
  for (const method of PAYMENT_METHODS) {
    const bucket = summary.byPaymentMethod[method];
    lines.push(['metodo', method, bucket.count, bucket.totalCents].map(csvCell).join(','));
  }
  lines.push(['ticket', 'folio', 'fecha', 'asiento', 'pasajero', 'metodo', 'estado_pago', 'importe_cents'].map(csvCell).join(','));
  for (const ticket of tickets) {
    lines.push(
      ['ticket', ticket.folio, ticket.createdAt, ticket.seatNumber, ticket.passengerName, ticket.paymentMethod, ticket.paymentStatus, ticket.priceCents]
        .map(csvCell)
        .join(','),
    );
  }
  return lines.join('\r\n');
}

function reconcileValue(shift: CashShift, reconciliation: CashShiftReconciliation | null): number | string {
  if (reconciliation) return reconciliation.declaredCashCents;
  return shift.declaredCashCents ?? '';
}
