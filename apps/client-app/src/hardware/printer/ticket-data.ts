import {
  DEFAULT_INSURANCE_LEGEND,
  DEFAULT_PRIVACY_NOTICE,
  type RouteStop,
  type Tenant,
  type Ticket,
  type TicketPrintData,
  type Trip,
  type Vehicle,
} from '@urbanti/shared-domain';

export interface TicketPrintContext {
  tenant: Pick<Tenant, 'commercialName' | 'businessName' | 'rfc'>;
  trip: Pick<Trip, 'departureDate' | 'scheduledTime'>;
  vehicle: Pick<Vehicle, 'economicNumber'>;
  stops: ReadonlyArray<Pick<RouteStop, 'id' | 'stopName'>>;
}

/** Maps a persisted ticket plus its trip context into the shared print view model. */
export function buildTicketPrintData(ticket: Ticket, context: TicketPrintContext): TicketPrintData {
  const originName = context.stops.find((stop) => stop.id === ticket.originStopId)?.stopName ?? 'Origen';
  const destinationName = context.stops.find((stop) => stop.id === ticket.destinationStopId)?.stopName ?? 'Destino';
  return {
    tenantCommercialName: context.tenant.commercialName,
    tenantBusinessName: context.tenant.businessName,
    tenantRfc: context.tenant.rfc,
    folio: ticket.folio,
    qrToken: ticket.qrToken,
    passengerName: ticket.passengerName,
    passengerType: ticket.passengerType,
    originName,
    destinationName,
    departureDate: context.trip.departureDate,
    departureTime: context.trip.scheduledTime,
    seatNumber: ticket.seatNumber,
    vehicleEconomicNumber: context.vehicle.economicNumber,
    priceCents: ticket.priceCents,
    taxCents: ticket.taxCents,
    taxRateBps: ticket.taxRateBps,
    paymentMethod: ticket.paymentMethod,
    saleChannel: ticket.saleChannel,
    issuedAt: ticket.createdAt,
    terminalId: ticket.terminalId,
    shiftId: ticket.cashShiftId,
    privacyNoticeText: DEFAULT_PRIVACY_NOTICE,
    insuranceLegend: DEFAULT_INSURANCE_LEGEND,
  };
}
