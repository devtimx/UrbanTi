import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INSURANCE_LEGEND,
  DEFAULT_PRIVACY_NOTICE,
  buildCashShiftCsv,
  formatCentsMxn,
  summarizeShiftSales,
  type CashShift,
  type Ticket,
  type TicketPrintData,
} from '@urbanti/shared-domain';
import {
  EscPosBuilder,
  columnsForPaper,
  toPrinterAscii,
  wrapText,
} from '@/hardware/printer/escpos-encoder';
import { buildReportEscPos, buildTicketEscPos } from '@/hardware/printer/ticket-format';
import { buildTicketPrintData } from '@/hardware/printer/ticket-data';
import { formatShiftReportLines, type ShiftReportView } from '@/features/cash-shift/report-format';
import { parseMxnToCents, parseMxnToCentsStrict } from '@/infra/money-input';

const SAMPLE_TICKET: Ticket = {
  id: '01900000-0000-7000-8000-000000009901',
  tenantId: '01900000-0000-7000-8000-000000000001',
  tripId: '01900000-0000-7000-8000-000000000504',
  branchId: null,
  saleGroupId: '01900000-0000-7000-8000-000000009900',
  saleIdempotencyKey: 'idem-key-00000001',
  cashShiftId: '01900000-0000-7000-8000-000000009800',
  folio: 'URB-2030-000001',
  seatNumber: 3,
  originStopId: '01900000-0000-7000-8000-000000000402',
  destinationStopId: '01900000-0000-7000-8000-000000000404',
  passengerName: 'María López Hernández',
  passengerPhone: '4431234567',
  passengerType: 'STUDENT',
  priceCents: 3200,
  taxRateBps: 1600,
  taxCents: 441,
  paymentMethod: 'CASH',
  paymentStatus: 'PAID',
  saleChannel: 'POS_OFFLINE',
  status: 'ACTIVE',
  conflictFlag: false,
  qrToken: 'URBT1.eyJ2IjoxLCJ0ayI6InRlc3QifQ.c2lnbmF0dXJlLXRlc3Q',
  boardedAt: null,
  terminalId: 'CAJA-01',
  createdByUserId: '01900000-0000-7000-8000-000000000102',
  createdAt: '2030-01-15T16:00:00.000Z',
  updatedAt: '2030-01-15T16:00:00.000Z',
  deletedAt: null,
};

function samplePrintData(): TicketPrintData {
  return buildTicketPrintData(SAMPLE_TICKET, {
    tenant: {
      commercialName: 'Sierra Azul',
      businessName: 'Transportes Sierra Azul S.A. de C.V.',
      rfc: 'TSA010101ABC',
    },
    trip: { departureDate: '2030-01-16', scheduledTime: '08:30' },
    vehicle: { economicNumber: 'U-14' },
    stops: [
      { id: '01900000-0000-7000-8000-000000000401', stopName: 'Morelia' },
      { id: '01900000-0000-7000-8000-000000000402', stopName: 'Cointzio' },
      { id: '01900000-0000-7000-8000-000000000403', stopName: 'Tiripetio' },
      { id: '01900000-0000-7000-8000-000000000404', stopName: 'Patzcuaro' },
    ],
  });
}

function indexOfSequence(haystack: Uint8Array, needle: readonly number[], from = 0): number {
  outer: for (let i = from; i <= haystack.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function decodeAscii(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
}

describe('ESC/POS encoder', () => {
  it('emits init, alignment, size, cut and 58/80mm column widths', () => {
    const bytes = new EscPosBuilder(58)
      .init()
      .align('center')
      .bold(true)
      .size(1, 1)
      .line('Hola')
      .cut()
      .build();
    expect(Array.from(bytes.slice(0, 2))).toEqual([0x1b, 0x40]);
    expect(indexOfSequence(bytes, [0x1b, 0x61, 0x01])).toBeGreaterThan(0);
    expect(indexOfSequence(bytes, [0x1b, 0x45, 0x01])).toBeGreaterThan(0);
    expect(indexOfSequence(bytes, [0x1d, 0x21, 0x11])).toBeGreaterThan(0);
    expect(indexOfSequence(bytes, [0x1d, 0x56, 0x41, 0x03])).toBeGreaterThan(0);
    expect(columnsForPaper(58)).toBe(32);
    expect(columnsForPaper(80)).toBe(48);
  });

  it('encodes the native GS ( k QR sequence with the signed payload', () => {
    const token = SAMPLE_TICKET.qrToken;
    const builder = new EscPosBuilder(58).init().qr(token, 6, 'M');
    const bytes = builder.build();
    // Model 2 selection, module size 6, EC level M (49), store header and print command.
    expect(indexOfSequence(bytes, [0x1d, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00])).toBeGreaterThan(0);
    expect(indexOfSequence(bytes, [0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, 0x06])).toBeGreaterThan(0);
    expect(indexOfSequence(bytes, [0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 49])).toBeGreaterThan(0);
    const length = token.length + 3;
    const storeStart = indexOfSequence(bytes, [0x1d, 0x28, 0x6b, length & 0xff, (length >> 8) & 0xff, 0x31, 0x50, 0x30]);
    expect(storeStart).toBeGreaterThan(0);
    const payloadStart = storeStart + 8;
    expect(decodeAscii(bytes.slice(payloadStart, payloadStart + token.length))).toBe(token);
    expect(indexOfSequence(bytes, [0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30])).toBeGreaterThan(payloadStart);
  });

  it('rejects empty or oversized QR payloads', () => {
    expect(() => new EscPosBuilder().qr('')).toThrow();
    expect(() => new EscPosBuilder().qr('x'.repeat(2001))).toThrow();
  });

  it('transliterates accents and control characters to printable ASCII', () => {
    expect(toPrinterAscii('María López — Niño · Pátzcuaro')).toBe('Maria Lopez - Nino   Patzcuaro');
    expect(toPrinterAscii('A\u0007B')).toBe('A B');
  });

  it('wraps long paragraphs at the paper column width without losing words', () => {
    const lines = wrapText(DEFAULT_PRIVACY_NOTICE, 32);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(32);
    expect(lines.join(' ')).toBe(DEFAULT_PRIVACY_NOTICE);
  });
});

describe('Ticket ESC/POS layout', () => {
  it('prints header, intermediate segment, total, legal legends and the QR payload, then cuts', () => {
    const data = samplePrintData();
    const bytes = buildTicketEscPos(data, { paperWidth: 58 });
    const ascii = decodeAscii(bytes);

    expect(indexOfSequence(bytes, [0x1b, 0x40])).toBe(0);
    expect(ascii).toContain('Sierra Azul');
    expect(ascii).toContain('Transportes Sierra Azul S.A. de');
    expect(ascii).toContain('C.V.');
    expect(ascii).toContain('RFC: TSA010101ABC');
    expect(ascii).toContain('FOLIO: URB-2030-000001');
    expect(ascii).toContain('Asiento: 3');
    expect(ascii).toContain('Origen: Cointzio');
    expect(ascii).toContain('Destino: Patzcuaro');
    expect(ascii).toContain('Pasajero: Maria Lopez Hernandez');
    expect(ascii).toContain('Tipo: Estudiante');
    expect(ascii).toContain('Pago: Efectivo');
    expect(ascii).toContain('Total: $32.00');
    expect(ascii).toContain('IVA incluido (16.00%): $4.41');
    expect(ascii).toContain('Seguro de viajero incluido');
    expect(ascii).toContain('Aviso de Privacidad Simplificado');
    expect(ascii).toContain('(LFPDPPP): sus datos personales');
    expect(ascii).toContain(data.qrToken);
    expect(indexOfSequence(bytes, [0x1d, 0x56, 0x41, 0x03])).toBeGreaterThan(0);
    expect(data.insuranceLegend).toBe(DEFAULT_INSURANCE_LEGEND);
    expect(data.privacyNoticeText).toBe(DEFAULT_PRIVACY_NOTICE);
  });

  it('supports 80mm paper with wider columns', () => {
    const bytes80 = buildTicketEscPos(samplePrintData(), { paperWidth: 80 });
    const ascii80 = decodeAscii(bytes80);
    // 48-column rule line.
    expect(ascii80).toContain('-'.repeat(48));
  });

  it('renders report cut sheets with title and automatic cut', () => {
    const bytes = buildReportEscPos('CORTE X', ['Terminal: CAJA-01', 'Efectivo esperado: $560.00']);
    const ascii = decodeAscii(bytes);
    expect(ascii).toContain('CORTE X');
    expect(ascii).toContain('Efectivo esperado: $560.00');
    expect(indexOfSequence(bytes, [0x1d, 0x56, 0x41, 0x03])).toBeGreaterThan(0);
  });
});

describe('Money input and cash shift report formatting', () => {
  it('parses MXN input into integer centavos without floating point', () => {
    expect(parseMxnToCents('45')).toBe(4500);
    expect(parseMxnToCents('45.5')).toBe(4550);
    expect(parseMxnToCents('45.50')).toBe(4550);
    expect(parseMxnToCents('$1,250.09')).toBe(125009);
    expect(parseMxnToCents('0.01')).toBe(1);
    expect(parseMxnToCents('')).toBeNull();
    expect(parseMxnToCents('12.345')).toBeNull();
    expect(parseMxnToCents('abc')).toBeNull();
    expect(parseMxnToCents('-5')).toBeNull();
    expect(() => parseMxnToCentsStrict('x', 'Efectivo declarado')).toThrowError(/Efectivo declarado/);
  });

  it('formats an X report and a Z report within 32-column thermal width', () => {
    const shift: CashShift = {
      id: '01900000-0000-7000-8000-000000009800',
      tenantId: '01900000-0000-7000-8000-000000000001',
      branchId: null,
      terminalId: 'CAJA-01',
      userId: '01900000-0000-7000-8000-000000000102',
      openedAt: '2030-01-15T16:00:00.000Z',
      closedAt: null,
      openingCashCents: 50_000,
      expectedCashCents: null,
      declaredCashCents: null,
      backupExported: false,
      notes: null,
      createdAt: '2030-01-15T16:00:00.000Z',
      updatedAt: '2030-01-15T16:00:00.000Z',
      deletedAt: null,
    };
    const tickets = [SAMPLE_TICKET];
    const summary = summarizeShiftSales(tickets);
    const openReport: ShiftReportView = {
      shift,
      summary,
      expectedCashCents: 53_200,
      reconciliation: null,
      tickets,
    };
    const xLines = formatShiftReportLines(openReport, {
      tenantName: 'Sierra Azul',
      operatorName: 'Ana Torres',
    });
    expect(xLines.join('\n')).toContain('X · TURNO ABIERTO');
    expect(xLines.join('\n')).toContain('Efectivo esperado');
    expect(xLines.join('\n')).toContain(formatCentsMxn(53_200));
    expect(xLines.join('\n')).not.toContain('Efectivo declarado');
    for (const line of xLines) expect(line.length).toBeLessThanOrEqual(32);

    const closedReport: ShiftReportView = {
      ...openReport,
      shift: { ...shift, closedAt: '2030-01-15T23:00:00.000Z', expectedCashCents: 53_200, declaredCashCents: 53_300, notes: 'Sobrante' },
      reconciliation: {
        openingCashCents: 50_000,
        cashSalesCents: 3200,
        expectedCashCents: 53_200,
        declaredCashCents: 53_300,
        differenceCents: 100,
        outcome: 'OVER',
      },
    };
    const zLines = formatShiftReportLines(closedReport, {
      tenantName: 'Sierra Azul',
      operatorName: 'Ana Torres',
    });
    const zText = zLines.join('\n');
    expect(zText).toContain('Z · TURNO CERRADO');
    expect(zText).toContain('SOBRANTE');
    expect(zText).toContain('Efectivo declarado');
    expect(zText).toContain('URB-2030-000001 A3');
    expect(zText).toContain('Efectivo · $32.00');
    for (const line of zLines) expect(line.length).toBeLessThanOrEqual(32);

    const csv = buildCashShiftCsv({ shift: closedReport.shift, summary, reconciliation: closedReport.reconciliation, tickets });
    expect(csv).toContain('resumen,outcome,OVER');
    expect(csv).toContain('resumen,difference_cents,100');
  });
});
