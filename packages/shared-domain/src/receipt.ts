import { formatCentsMxn } from './money';
import type { PassengerType, PaymentMethod } from './types';

export const PASSENGER_TYPE_LABELS: Record<PassengerType, string> = {
  ADULT: 'Adulto',
  CHILD: 'Niño',
  INAPAM: 'INAPAM',
  STUDENT: 'Estudiante',
};

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  CASH: 'Efectivo',
  CARD_TERMINAL: 'Terminal bancaria',
  MERCADOPAGO: 'Mercado Pago',
  CONEKTA: 'Conekta',
  TRANSFER: 'Transferencia',
};

export interface TicketPrintData {
  tenantCommercialName: string;
  tenantBusinessName: string;
  tenantRfc: string;
  folio: string;
  qrToken: string;
  passengerName: string;
  passengerType: PassengerType;
  originName: string;
  destinationName: string;
  departureDate: string;
  departureTime: string | null;
  seatNumber: number;
  vehicleEconomicNumber: string;
  priceCents: number;
  taxCents: number;
  taxRateBps: number;
  paymentMethod: PaymentMethod;
  saleChannel: string;
  issuedAt: string;
  terminalId: string | null;
  shiftId: string | null;
  privacyNoticeText: string;
  insuranceLegend: string;
}

/**
 * Pure ticket view model shared by ESC/POS and browser printing. The
 * LFPDPPP privacy notice and traveler insurance legend are mandatory on the
 * printed ticket (see SPEC 4.2).
 */
export function buildTicketPrintLines(data: TicketPrintData): string[] {
  const lines: string[] = [
    data.tenantCommercialName,
    data.tenantBusinessName,
    `RFC: ${data.tenantRfc}`,
    '--------------------------------',
    `FOLIO: ${data.folio}`,
    `Fecha: ${data.issuedAt}`,
    `Corrida: ${data.departureDate} ${data.departureTime ?? 'CUPO LLENO'}`,
    `Unidad: ${data.vehicleEconomicNumber}`,
    `Asiento: ${data.seatNumber}`,
    `Origen: ${data.originName}`,
    `Destino: ${data.destinationName}`,
    `Pasajero: ${data.passengerName}`,
    `Tipo: ${PASSENGER_TYPE_LABELS[data.passengerType]}`,
    `Pago: ${PAYMENT_METHOD_LABELS[data.paymentMethod]}`,
    `Total: ${formatCentsMxn(data.priceCents)}`,
    `IVA incluido (${(data.taxRateBps / 100).toFixed(2)}%): ${formatCentsMxn(data.taxCents)}`,
    `Canal: ${data.saleChannel}`,
  ];
  if (data.terminalId) lines.push(`Terminal: ${data.terminalId}`);
  if (data.shiftId) lines.push(`Corte: ${data.shiftId.slice(-8)}`);
  lines.push('--------------------------------');
  lines.push(data.insuranceLegend);
  lines.push(data.privacyNoticeText);
  lines.push('Conserve este boleto. Presente el codigo QR al abordar.');
  return lines;
}

export const DEFAULT_INSURANCE_LEGEND =
  'Seguro de viajero incluido. Su nombre se registra para la poliza de seguro en transporte publico.';
export const DEFAULT_PRIVACY_NOTICE =
  'Aviso de Privacidad Simplificado (LFPDPPP): sus datos personales se usan unicamente para la emision del boleto, seguro de viajero y control de abordaje.';
