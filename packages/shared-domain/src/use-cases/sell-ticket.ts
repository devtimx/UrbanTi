import { DomainError } from '../errors';
import { quoteFare, sumQuotes } from '../fares';
import type { FillCapacityProgress } from '../scheduling';
import { getFillCapacityProgress, evaluateTripSaleWindow, nextFillCapacityStatus } from '../scheduling';
import { getPassengerSeatNumbers } from '../seat-layouts';
import { findConflictingTicketsForSeat, orderStopsByStopOrder, type SegmentTicketLike } from '../segment';
import { issueTicketQrToken, type QrTokenSigner } from '../qr';
import type { Clock, DomainEvent, EventBus, IdGenerator, Repositories, UnitOfWork } from '../ports';
import { parseWithSchema, sellTicketInputSchema, type SellTicketInput } from '../schemas';
import type { SaleChannel, Ticket, TripStatus } from '../types';
import { assertActiveUserWithRole, publishAfterCommit } from './shared';

export interface TicketSaleDeps {
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  qrSigner: QrTokenSigner;
  events?: EventBus;
}

export interface TicketSaleResult {
  saleGroupId: string;
  replayed: boolean;
  tickets: Ticket[];
  seatNumbers: number[];
  totalCents: number;
  subtotalCents: number;
  taxCents: number;
  cashReceivedCents: number | null;
  changeCents: number;
  shiftId: string | null;
  tripStatus: TripStatus;
}

interface PreparedSale {
  result: TicketSaleResult;
  events: DomainEvent[];
}

function buildSaleResult(
  input: SellTicketInput,
  tickets: Ticket[],
  options: { replayed: boolean; tripStatus: TripStatus },
): TicketSaleResult {
  const ordered = [...tickets].sort((a, b) => a.seatNumber - b.seatNumber);
  const totalCents = ordered.reduce((sum, ticket) => sum + ticket.priceCents, 0);
  const taxCents = ordered.reduce((sum, ticket) => sum + ticket.taxCents, 0);
  const isCash = input.paymentMethod === 'CASH';
  const cashReceivedCents = isCash ? (input.cashReceivedCents ?? 0) : null;
  return {
    saleGroupId: ordered[0]?.saleGroupId ?? '',
    replayed: options.replayed,
    tickets: ordered,
    seatNumbers: ordered.map((ticket) => ticket.seatNumber),
    totalCents,
    subtotalCents: totalCents - taxCents,
    taxCents,
    cashReceivedCents,
    changeCents: isCash ? Math.max(0, (cashReceivedCents ?? 0) - totalCents) : 0,
    shiftId: ordered[0]?.cashShiftId ?? null,
    tripStatus: options.tripStatus,
  };
}

function replayMatches(existing: Ticket[], input: SellTicketInput): boolean {
  if (existing.length !== input.seatNumbers.length) return false;
  const existingSeats = existing.map((ticket) => ticket.seatNumber).sort((a, b) => a - b);
  const requestedSeats = [...input.seatNumbers].sort((a, b) => a - b);
  if (existingSeats.some((seat, index) => seat !== requestedSeats[index])) return false;
  return existing.every(
    (ticket) =>
      ticket.tripId === input.tripId &&
      ticket.originStopId === input.originStopId &&
      ticket.destinationStopId === input.destinationStopId &&
      ticket.passengerType === input.passengerType &&
      ticket.paymentMethod === input.paymentMethod &&
      ticket.saleChannel === input.saleChannel,
  );
}

/**
 * Sell one or more seats for a route segment.
 *
 * Atomicity: idempotency lookup, availability check, folio allocation, QR
 * issuance and ticket inserts all execute inside a single UnitOfWork
 * transaction. The unique (tenant, idempotency key, seat) index plus the
 * serialized transaction protect against duplicate or double-sold tickets.
 */
export class SellTicketUseCase {
  constructor(private readonly deps: TicketSaleDeps) {}

  async execute(rawInput: SellTicketInput): Promise<TicketSaleResult> {
    const input = parseWithSchema(sellTicketInputSchema, rawInput);
    const { result, events } = await this.deps.uow.transaction<PreparedSale>(async (repos) => {
      return this.sellInsideTransaction(repos, input);
    });
    await publishAfterCommit(this.deps.events, events);
    return result;
  }

  private async sellInsideTransaction(repos: Repositories, input: SellTicketInput): Promise<PreparedSale> {
    const now = this.deps.clock.now();
    const nowIso = now.toISOString();
    const events: DomainEvent[] = [];

    const trip = await repos.trips.findById(input.tenantId, input.tripId);
    if (!trip) throw new DomainError('TRIP_NOT_FOUND', 'Trip was not found');

    const existing = await repos.tickets.findBySaleIdempotencyKey(input.tenantId, input.idempotencyKey);
    if (existing.length > 0) {
      if (!replayMatches(existing, input)) {
        throw new DomainError(
          'IDEMPOTENCY_KEY_CONFLICT',
          'Idempotency key was already used with a different sale request',
        );
      }
      return {
        result: buildSaleResult(input, existing, { replayed: true, tripStatus: trip.status }),
        events: [],
      };
    }

    const route = await repos.routes.findById(input.tenantId, trip.routeId);
    if (!route) throw new DomainError('ROUTE_NOT_FOUND', 'Route for this trip was not found');
    const vehicle = await repos.vehicles.findById(input.tenantId, trip.vehicleId);
    if (!vehicle) throw new DomainError('VEHICLE_NOT_FOUND', 'Vehicle for this trip was not found');

    const window = evaluateTripSaleWindow({ trip, route, now });
    if (!window.allowed) {
      throw new DomainError(window.code ?? 'TRIP_NOT_BOOKABLE', window.message ?? 'Trip is not bookable');
    }

    let cashShiftId: string | null = null;
    let actorUserId: string | null = null;
    let branchId: string | null = null;
    if (input.saleChannel === 'POS_OFFLINE') {
      const operator = assertActiveUserWithRole(
        await repos.users.findById(input.tenantId, input.operatorUserId ?? ''),
        ['OWNER', 'DISPATCHER'],
      );
      actorUserId = operator.id;
      const openShift = await repos.cashShifts.findOpenByTerminal(input.tenantId, input.terminalId ?? '');
      if (!openShift) {
        throw new DomainError('SHIFT_NOT_OPEN', 'Open a cash shift before selling tickets at this terminal');
      }
      cashShiftId = openShift.id;
      // The issuing branch is the branch booth bound to the origin stop; null
      // when the stop has no booth or the deployment has no branch catalog yet.
      const originBranch = await repos.branches.findByRouteStop(input.tenantId, input.originStopId);
      branchId = openShift.branchId ?? originBranch?.id ?? null;
    }

    const orderedStops = orderStopsByStopOrder(await repos.routes.findStopsByRoute(input.tenantId, route.id));
    const stopIndexById = new Map(orderedStops.map((stop, index) => [stop.id, index]));
    const originIndex = stopIndexById.get(input.originStopId);
    const destinationIndex = stopIndexById.get(input.destinationStopId);
    if (originIndex === undefined || destinationIndex === undefined) {
      throw new DomainError('INVALID_SEGMENT', 'Origin or destination stop does not belong to the route');
    }
    if (originIndex >= destinationIndex) {
      throw new DomainError('INVALID_SEGMENT', 'Origin stop must precede destination stop');
    }
    const isFullRoute = originIndex === 0 && destinationIndex === orderedStops.length - 1;
    if (!isFullRoute && !route.allowsIntermediateStops) {
      throw new DomainError('SEGMENT_NOT_ALLOWED', 'This route only sells the full origin-destination trip');
    }

    const activeTickets = await repos.tickets.listByTrip(input.tenantId, trip.id);
    const indexedTickets: SegmentTicketLike[] = activeTickets.map((ticket) => {
      const ticketOrigin = stopIndexById.get(ticket.originStopId);
      const ticketDestination = stopIndexById.get(ticket.destinationStopId);
      if (ticketOrigin === undefined || ticketDestination === undefined) {
        throw new DomainError('INVALID_SEGMENT', 'Existing ticket references a stop outside the route', {
          ticketId: ticket.id,
        });
      }
      return {
        id: ticket.id,
        seatNumber: ticket.seatNumber,
        originStopIndex: ticketOrigin,
        destinationStopIndex: ticketDestination,
        status: ticket.status,
        paymentStatus: ticket.paymentStatus,
        deletedAt: ticket.deletedAt,
      };
    });

    const layoutSeats = new Set(getPassengerSeatNumbers(vehicle.seatLayout));
    const uniqueSeats = [...new Set(input.seatNumbers)].sort((a, b) => a - b);
    for (const seatNumber of uniqueSeats) {
      if (!layoutSeats.has(seatNumber)) {
        throw new DomainError('SEAT_NOT_FOUND', `Seat ${seatNumber} does not exist in this vehicle layout`, {
          seatNumber,
        });
      }
      const conflicts = findConflictingTicketsForSeat(indexedTickets, seatNumber, originIndex, destinationIndex);
      if (conflicts.length > 0) {
        throw new DomainError('SEAT_NOT_AVAILABLE_FOR_SEGMENT', `Seat ${seatNumber} is not available for the selected segment`, {
          seatNumber,
          conflictingTicketIds: conflicts.map((ticket) => ticket.id),
        });
      }
    }

    const fares = await repos.routes.findFaresByRoute(input.tenantId, route.id);
    const quotes = uniqueSeats.map((seatNumber) => ({
      seatNumber,
      quote: quoteFare({
        stops: orderedStops,
        fares,
        originStopId: input.originStopId,
        destinationStopId: input.destinationStopId,
        passengerType: input.passengerType,
      }),
    }));
    const totals = sumQuotes(quotes.map((item) => item.quote));

    const isCash = input.paymentMethod === 'CASH';
    if (isCash) {
      const received = input.cashReceivedCents ?? 0;
      if (received < totals.totalCents) {
        throw new DomainError('INVALID_PAYMENT_AMOUNT', 'Cash received is less than the total amount', {
          cashReceivedCents: received,
          totalCents: totals.totalCents,
        });
      }
    }

    const saleGroupId = this.deps.ids.next();
    const paymentStatus = input.saleChannel === 'POS_OFFLINE' ? 'PAID' : 'PENDING';
    const saleChannel: SaleChannel = input.saleChannel;
    const year = now.getUTCFullYear();
    // Each physical terminal (or online channel) owns its own folio sequence so
    // offline sales on different terminals can never collide when syncing.
    const folioScope =
      saleChannel === 'POS_OFFLINE' ? (input.terminalId ?? '') : saleChannel === 'WEB_PWA' ? 'WEB' : 'APP';
    const tickets: Ticket[] = [];

    for (const { seatNumber, quote } of quotes) {
      const ticketId = this.deps.ids.next();
      const sequence = await repos.counters.nextValue(input.tenantId, `ticket_folio:${folioScope}:${year}`);
      const folio = `URB-${folioScope}-${year}-${String(sequence).padStart(6, '0')}`;
      const qrToken = await issueTicketQrToken(
        {
          v: 1,
          tid: input.tenantId,
          tk: ticketId,
          tr: trip.id,
          sn: seatNumber,
          os: input.originStopId,
          ds: input.destinationStopId,
          folio,
          iat: nowIso,
        },
        this.deps.qrSigner,
      );

      const ticket: Ticket = {
        id: ticketId,
        tenantId: input.tenantId,
        tripId: trip.id,
        branchId,
        saleGroupId,
        saleIdempotencyKey: input.idempotencyKey,
        cashShiftId,
        folio,
        seatNumber,
        originStopId: input.originStopId,
        destinationStopId: input.destinationStopId,
        passengerName: input.passengerName,
        passengerPhone: input.passengerPhone ?? null,
        passengerType: input.passengerType,
        priceCents: quote.totalCents,
        taxRateBps: quote.taxRateBps,
        taxCents: quote.taxCents,
        paymentMethod: input.paymentMethod,
        paymentStatus,
        saleChannel,
        status: 'ACTIVE',
        conflictFlag: false,
        qrToken,
        boardedAt: null,
        terminalId: input.terminalId ?? null,
        createdByUserId: actorUserId,
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      };

      await repos.tickets.insert(ticket);
      tickets.push(ticket);

      await repos.auditLogs.append({
        id: this.deps.ids.next(),
        tenantId: input.tenantId,
        actorUserId,
        action: 'ticket.sold',
        entityType: 'ticket',
        entityId: ticket.id,
        metadataJson: JSON.stringify({
          folio,
          saleGroupId,
          tripId: trip.id,
          seatNumber,
          originStopId: input.originStopId,
          destinationStopId: input.destinationStopId,
          totalCents: quote.totalCents,
          paymentMethod: input.paymentMethod,
          saleChannel,
        }),
        createdAt: nowIso,
      });

      events.push({
        type: 'ticket.sold',
        occurredAt: nowIso,
        tenantId: input.tenantId,
        ticketId: ticket.id,
        tripId: trip.id,
        saleGroupId,
        saleChannel,
        passengerType: input.passengerType,
        totalCents: quote.totalCents,
        shiftId: cashShiftId,
      });
    }

    let tripStatus = trip.status;
    if (trip.mode === 'FILL_CAPACITY' && trip.status === 'FORMING') {
      const tripTickets = await repos.tickets.listByTrip(input.tenantId, trip.id);
      const progress = this.calculateProgress(tripTickets, vehicle.totalSeats, route.minPassengersToDepart);
      const nextStatus = nextFillCapacityStatus(progress, trip.status);
      if (nextStatus !== trip.status) {
        await repos.trips.updateStatus(input.tenantId, trip.id, nextStatus, { updatedAt: nowIso });
        tripStatus = nextStatus;
        events.push({
          type: 'trip.ready_to_depart',
          occurredAt: nowIso,
          tenantId: input.tenantId,
          tripId: trip.id,
          occupiedSeats: progress.occupiedSeats,
          minPassengersToDepart: progress.minPassengersToDepart,
        });
      }
    }

    return {
      result: buildSaleResult(input, tickets, { replayed: false, tripStatus }),
      events,
    };
  }

  private calculateProgress(
    tickets: Ticket[],
    totalSeats: number,
    minPassengersToDepart: number,
  ): FillCapacityProgress {
    const seatNumbers = new Set<number>();
    for (const ticket of tickets) {
      if (ticket.deletedAt) continue;
      if (ticket.paymentStatus === 'REFUNDED') continue;
      if (ticket.status === 'CANCELLED' || ticket.status === 'REQUIRES_REASSIGNMENT') continue;
      seatNumbers.add(ticket.seatNumber);
    }
    return getFillCapacityProgress({ occupiedSeatNumbers: seatNumbers, totalSeats, minPassengersToDepart });
  }
}
