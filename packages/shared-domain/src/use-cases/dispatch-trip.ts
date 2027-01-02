import { DomainError } from '../errors';
import { calculateDriverLiquidation } from '../liquidation';
import type { Clock, DomainEvent, EventBus, IdGenerator, UnitOfWork } from '../ports';
import { evaluateFillCapacityDispatch, getFillCapacityProgress, type FillCapacityProgress } from '../scheduling';
import { dispatchTripInputSchema, parseWithSchema, type DispatchTripInput } from '../schemas';
import type { Ticket, Trip, TripLiquidation } from '../types';
import { assertActiveUserWithRole, publishAfterCommit } from './shared';

export interface DispatchTripDeps {
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  events?: EventBus;
}

export interface DispatchTripResult {
  trip: Trip;
  liquidation: TripLiquidation;
  progress: FillCapacityProgress;
  forced: boolean;
}

function isRevenueTicket(ticket: Ticket): boolean {
  if (ticket.deletedAt) return false;
  if (ticket.paymentStatus !== 'PAID') return false;
  return ticket.status !== 'CANCELLED' && ticket.status !== 'REQUIRES_REASSIGNMENT';
}

export class DispatchTripUseCase {
  constructor(private readonly deps: DispatchTripDeps) {}

  /**
   * Closes sales by moving the trip IN_TRANSIT and generates the driver
   * liquidation sheet. FILL_CAPACITY trips require the threshold unless an
   * OWNER forces the departure (audited).
   */
  async execute(rawInput: DispatchTripInput): Promise<DispatchTripResult> {
    const input = parseWithSchema(dispatchTripInputSchema, rawInput);
    let event: DomainEvent | null = null;

    const result = await this.deps.uow.transaction(async (repos) => {
      const nowIso = this.deps.clock.now().toISOString();
      const user = await repos.users.findById(input.tenantId, input.userId);
      const actor = assertActiveUserWithRole(user, ['OWNER', 'DISPATCHER']);

      const trip = await repos.trips.findById(input.tenantId, input.tripId);
      if (!trip) throw new DomainError('TRIP_NOT_FOUND', 'Trip was not found');
      const route = await repos.routes.findById(input.tenantId, trip.routeId);
      if (!route) throw new DomainError('ROUTE_NOT_FOUND', 'Route for this trip was not found');
      const vehicle = await repos.vehicles.findById(input.tenantId, trip.vehicleId);
      if (!vehicle) throw new DomainError('VEHICLE_NOT_FOUND', 'Vehicle for this trip was not found');

      const tickets = await repos.tickets.listByTrip(input.tenantId, trip.id);
      const occupiedSeats = new Set<number>();
      let grossIncomeCents = 0;
      for (const ticket of tickets) {
        if (ticket.deletedAt) continue;
        if (ticket.paymentStatus === 'REFUNDED') continue;
        if (ticket.status === 'CANCELLED' || ticket.status === 'REQUIRES_REASSIGNMENT') continue;
        occupiedSeats.add(ticket.seatNumber);
        if (isRevenueTicket(ticket)) grossIncomeCents += ticket.priceCents;
      }

      const progress = getFillCapacityProgress({
        occupiedSeatNumbers: occupiedSeats,
        totalSeats: vehicle.totalSeats,
        minPassengersToDepart: route.minPassengersToDepart,
      });

      const decision = evaluateFillCapacityDispatch({
        trip,
        progress,
        actorRole: actor.role,
        force: input.force,
      });
      if (!decision.allowed) {
        throw new DomainError(decision.code ?? 'FILL_CAPACITY_THRESHOLD_NOT_REACHED', decision.message ?? 'Trip cannot depart');
      }

      const existingLiquidation = await repos.liquidations.findByTripId(input.tenantId, trip.id);
      if (existingLiquidation) {
        throw new DomainError('LIQUIDATION_ALREADY_EXISTS', 'Trip already has a liquidation sheet');
      }

      const computed = calculateDriverLiquidation({
        grossIncomeCents,
        fuelExpenseCents: input.fuelExpenseCents ?? 0,
        tollExpenseCents: input.tollExpenseCents ?? 0,
        otherExpensesCents: input.otherExpenseCents ?? 0,
        driverCommissionRateBps: route.driverCommissionBps,
      });

      const routeStops = await repos.routes.findStopsByRoute(input.tenantId, trip.routeId);
      const originStop = [...routeStops].sort((a, b) => a.stopOrder - b.stopOrder)[0] ?? null;
      let branchId: string | null = null;
      if (originStop?.branchId) {
        const originBranch = await repos.branches.findById(input.tenantId, originStop.branchId);
        branchId = originBranch?.id ?? null;
      }

      const liquidation: TripLiquidation = {
        id: this.deps.ids.next(),
        tenantId: input.tenantId,
        branchId,
        tripId: trip.id,
        grossIncomeCents: computed.grossIncomeCents,
        fuelExpenseCents: computed.fuelExpenseCents,
        tollExpenseCents: computed.tollExpenseCents,
        otherExpensesCents: computed.otherExpensesCents,
        driverCommissionCents: computed.driverCommissionCents,
        netDeliveredCents: computed.netDeliveredCents,
        commissionRateBps: computed.driverCommissionRateBps,
        notes: input.notes ?? null,
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      };
      await repos.liquidations.insert(liquidation);

      await repos.trips.updateStatus(input.tenantId, trip.id, 'IN_TRANSIT', {
        departedAt: nowIso,
        updatedAt: nowIso,
      });

      const updatedTrip: Trip = { ...trip, status: 'IN_TRANSIT', departedAt: nowIso, updatedAt: nowIso };

      await repos.auditLogs.append({
        id: this.deps.ids.next(),
        tenantId: input.tenantId,
        actorUserId: actor.id,
        action: decision.forced ? 'trip.dispatched_forced' : 'trip.dispatched',
        entityType: 'trip',
        entityId: trip.id,
        metadataJson: JSON.stringify({
          forced: decision.forced,
          occupiedSeats: progress.occupiedSeats,
          minPassengersToDepart: progress.minPassengersToDepart,
          grossIncomeCents,
          netDeliveredCents: computed.netDeliveredCents,
        }),
        createdAt: nowIso,
      });

      event = {
        type: 'trip.dispatched',
        occurredAt: nowIso,
        tenantId: input.tenantId,
        tripId: trip.id,
        forced: decision.forced,
        grossIncomeCents,
        netDeliveredCents: computed.netDeliveredCents,
      };

      return { trip: updatedTrip, liquidation, progress, forced: decision.forced };
    });

    await publishAfterCommit(this.deps.events, event ? [event] : []);
    return result;
  }
}
