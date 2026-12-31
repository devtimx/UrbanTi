import {
  PAYMENT_METHOD_LABELS,
  PAYMENT_METHODS,
  formatCentsMxn,
  type CashShiftReconciliation,
  type ShiftSalesSummary,
  type Ticket,
} from '@urbanti/shared-domain';
import type { CashShift } from '@urbanti/shared-domain';

export interface ShiftReportView {
  shift: CashShift;
  summary: ShiftSalesSummary;
  expectedCashCents: number;
  reconciliation: CashShiftReconciliation | null;
  tickets: Ticket[];
}

const METHOD_ORDER = [...PAYMENT_METHODS];

function padRight(value: string, length: number): string {
  return value.length >= length ? value.slice(0, length) : value.padEnd(length, ' ');
}

function padLeft(value: string, length: number): string {
  return value.length >= length ? value.slice(0, length) : value.padStart(length, ' ');
}

function compactTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Formats an X (open) or Z (closed) corte report into 32-column thermal lines. */
export function formatShiftReportLines(
  report: ShiftReportView,
  options: { tenantName: string; operatorName: string; terminalLabel?: string },
): string[] {
  const { shift, summary, reconciliation, tickets } = report;
  const width = 32;
  const rule = '-'.repeat(width);
  const status = shift.closedAt ? 'Z · TURNO CERRADO' : 'X · TURNO ABIERTO';
  const lines: string[] = [];
  lines.push(options.tenantName.toUpperCase().slice(0, width));
  lines.push(status);
  lines.push(`Terminal: ${shift.terminalId}`.slice(0, width));
  lines.push(`Operador: ${options.operatorName}`.slice(0, width));
  lines.push(`Apertura: ${compactTimestamp(shift.openedAt)}`);
  if (shift.closedAt) lines.push(`Cierre: ${compactTimestamp(shift.closedAt)}`);
  lines.push(rule);
  lines.push(padRight('Fondo inicial', 20) + padLeft(formatCentsMxn(shift.openingCashCents), 12));
  lines.push(rule);
  lines.push('VENTAS POR METODO');
  for (const method of METHOD_ORDER) {
    const bucket = summary.byPaymentMethod[method];
    if (bucket.count === 0 && method !== 'CASH') continue;
    lines.push(
      padRight(`${PAYMENT_METHOD_LABELS[method]} (${bucket.count})`, 20) +
        padLeft(formatCentsMxn(bucket.totalCents), 12),
    );
  }
  lines.push(rule);
  lines.push(padRight(`Boletos pagados: ${summary.ticketCount}`, width));
  lines.push(padRight('Total vendido', 20) + padLeft(formatCentsMxn(summary.totalSalesCents), 12));
  lines.push(padRight('Efectivo esperado', 20) + padLeft(formatCentsMxn(report.expectedCashCents), 12));
  if (reconciliation) {
    lines.push(padRight('Efectivo declarado', 20) + padLeft(formatCentsMxn(reconciliation.declaredCashCents), 12));
    const difference = reconciliation.differenceCents;
    const sign = difference > 0 ? '+' : '';
    lines.push(
      padRight('Diferencia', 20) + padLeft(`${sign}${formatCentsMxn(Math.abs(difference))}`, 12),
    );
    const outcomeLabel =
      reconciliation.outcome === 'BALANCED' ? 'CUADRADO' : reconciliation.outcome === 'OVER' ? 'SOBRANTE' : 'FALTANTE';
    lines.push(padRight('Resultado', 20) + padLeft(outcomeLabel, 12));
  }
  if (shift.notes) {
    lines.push(rule);
    lines.push(`Notas: ${shift.notes}`);
  }
  lines.push(rule);
  lines.push(`BOLETOS (${tickets.length})`);
  for (const ticket of tickets) {
    lines.push(`${ticket.folio} A${ticket.seatNumber}`.slice(0, width));
    lines.push(
      `  ${PAYMENT_METHOD_LABELS[ticket.paymentMethod]} · ${formatCentsMxn(ticket.priceCents)}`.slice(0, width),
    );
  }
  lines.push(rule);
  lines.push(`Firma: ${'_'.repeat(width - 7)}`);
  return lines;
}
