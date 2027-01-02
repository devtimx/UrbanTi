import { and, asc, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import type {
  AuditLog,
  AuditLogRepository,
  Branch,
  BranchRepository,
  CashShift,
  CashShiftClosePatch,
  CashShiftRepository,
  CounterRepository,
  RefreshToken,
  RefreshTokenRepository,
  RefreshTokenRotationPatch,
  Repositories,
  RouteFare,
  RouteRepository,
  RouteStop,
  TenantRepository,
  Ticket,
  TicketPatch,
  TicketRepository,
  Trip,
  TripLiquidationRepository,
  TripRepository,
  TripStatusPatch,
  UserRepository,
  VehicleRepository,
  Route,
  TripLiquidation,
  User,
  Vehicle,
} from '@urbanti/shared-domain';
import type { AppDatabase } from './client';
import {
  auditLogs,
  branches,
  cashShifts,
  counters,
  refreshTokens,
  routeFares,
  routes,
  routeStops,
  tenants,
  tickets,
  tripLiquidations,
  trips,
  users,
  vehicles,
} from './schema/sqlite';

const notDeleted = (table: { deletedAt: AnySQLiteColumn }) => isNull(table.deletedAt);

export function createDrizzleRepositories(db: AppDatabase): Repositories {
  const tenantRepo: TenantRepository = {
    async findById(id) {
      const rows = await db.select().from(tenants).where(and(eq(tenants.id, id), notDeleted(tenants))).limit(1);
      return rows[0] ?? null;
    },
  };

  const branchRepo: BranchRepository = {
    async findById(tenantId, id) {
      const rows = await db
        .select()
        .from(branches)
        .where(and(eq(branches.tenantId, tenantId), eq(branches.id, id), notDeleted(branches)))
        .limit(1);
      return (rows[0] as Branch | undefined) ?? null;
    },
    async findByCode(tenantId, code) {
      const rows = await db
        .select()
        .from(branches)
        .where(and(eq(branches.tenantId, tenantId), eq(branches.code, code), notDeleted(branches)))
        .limit(1);
      return (rows[0] as Branch | undefined) ?? null;
    },
    async findByRouteStop(tenantId, routeStopId) {
      const rows = await db
        .select()
        .from(branches)
        .where(
          and(
            eq(branches.tenantId, tenantId),
            eq(branches.routeStopId, routeStopId),
            eq(branches.isActive, true),
            notDeleted(branches),
          ),
        )
        .limit(1);
      return (rows[0] as Branch | undefined) ?? null;
    },
    async listByTenant(tenantId) {
      const rows = await db
        .select()
        .from(branches)
        .where(and(eq(branches.tenantId, tenantId), notDeleted(branches)))
        .orderBy(asc(branches.code));
      return rows as Branch[];
    },
    async markLastSeen(tenantId, id, lastSeenAt) {
      await db
        .update(branches)
        .set({ lastSeenAt })
        .where(and(eq(branches.tenantId, tenantId), eq(branches.id, id), notDeleted(branches)));
    },
  };

  const userRepo: UserRepository = {
    async findById(tenantId, id) {
      const rows = await db
        .select()
        .from(users)
        .where(and(eq(users.tenantId, tenantId), eq(users.id, id), notDeleted(users)))
        .limit(1);
      return (rows[0] as User | undefined) ?? null;
    },
    async listByTenant(tenantId) {
      const rows = await db
        .select()
        .from(users)
        .where(and(eq(users.tenantId, tenantId), notDeleted(users)))
        .orderBy(asc(users.fullName));
      return rows as User[];
    },
  };

  const routeRepo: RouteRepository = {
    async findById(tenantId, id) {
      const rows = await db
        .select()
        .from(routes)
        .where(and(eq(routes.tenantId, tenantId), eq(routes.id, id), notDeleted(routes)))
        .limit(1);
      return (rows[0] as Route | undefined) ?? null;
    },
    async listByTenant(tenantId) {
      const rows = await db
        .select()
        .from(routes)
        .where(and(eq(routes.tenantId, tenantId), notDeleted(routes)))
        .orderBy(asc(routes.name));
      return rows as Route[];
    },
    async findStopsByRoute(tenantId, routeId) {
      const rows = await db
        .select()
        .from(routeStops)
        .where(and(eq(routeStops.tenantId, tenantId), eq(routeStops.routeId, routeId), notDeleted(routeStops)))
        .orderBy(asc(routeStops.stopOrder));
      return rows as RouteStop[];
    },
    async findFaresByRoute(tenantId, routeId) {
      const rows = await db
        .select()
        .from(routeFares)
        .where(and(eq(routeFares.tenantId, tenantId), eq(routeFares.routeId, routeId), notDeleted(routeFares)));
      return rows as RouteFare[];
    },
  };

  const vehicleRepo: VehicleRepository = {
    async findById(tenantId, id) {
      const rows = await db
        .select()
        .from(vehicles)
        .where(and(eq(vehicles.tenantId, tenantId), eq(vehicles.id, id), notDeleted(vehicles)))
        .limit(1);
      return (rows[0] as Vehicle | undefined) ?? null;
    },
    async listByTenant(tenantId) {
      const rows = await db
        .select()
        .from(vehicles)
        .where(and(eq(vehicles.tenantId, tenantId), notDeleted(vehicles)))
        .orderBy(asc(vehicles.economicNumber));
      return rows as Vehicle[];
    },
  };

  const tripRepo: TripRepository = {
    async findById(tenantId, id) {
      const rows = await db
        .select()
        .from(trips)
        .where(and(eq(trips.tenantId, tenantId), eq(trips.id, id), notDeleted(trips)))
        .limit(1);
      return (rows[0] as Trip | undefined) ?? null;
    },
    async listByTenant(tenantId) {
      const rows = await db
        .select()
        .from(trips)
        .where(and(eq(trips.tenantId, tenantId), notDeleted(trips)))
        .orderBy(asc(trips.departureDate), asc(trips.scheduledTime));
      return rows as Trip[];
    },
    async listByDate(tenantId, departureDate) {
      const rows = await db
        .select()
        .from(trips)
        .where(and(eq(trips.tenantId, tenantId), eq(trips.departureDate, departureDate), notDeleted(trips)))
        .orderBy(asc(trips.scheduledTime));
      return rows as Trip[];
    },
    async updateStatus(tenantId, tripId, status, patch: TripStatusPatch) {
      await db
        .update(trips)
        .set({ status, ...patch })
        .where(and(eq(trips.tenantId, tenantId), eq(trips.id, tripId), notDeleted(trips)));
    },
  };

  const ticketRepo: TicketRepository = {
    async findById(tenantId, id) {
      const rows = await db
        .select()
        .from(tickets)
        .where(and(eq(tickets.tenantId, tenantId), eq(tickets.id, id), notDeleted(tickets)))
        .limit(1);
      return (rows[0] as Ticket | undefined) ?? null;
    },
    async findByIdIncludingDeleted(tenantId, id) {
      const rows = await db
        .select()
        .from(tickets)
        .where(and(eq(tickets.tenantId, tenantId), eq(tickets.id, id)))
        .limit(1);
      return (rows[0] as Ticket | undefined) ?? null;
    },
    async listByTrip(tenantId, tripId) {
      const rows = await db
        .select()
        .from(tickets)
        .where(and(eq(tickets.tenantId, tenantId), eq(tickets.tripId, tripId), notDeleted(tickets)))
        .orderBy(asc(tickets.createdAt), asc(tickets.seatNumber));
      return rows as Ticket[];
    },
    async findBySaleIdempotencyKey(tenantId, key) {
      const rows = await db
        .select()
        .from(tickets)
        .where(
          and(
            eq(tickets.tenantId, tenantId),
            eq(tickets.saleIdempotencyKey, key),
            notDeleted(tickets),
          ),
        )
        .orderBy(asc(tickets.seatNumber));
      return rows as Ticket[];
    },
    async findByShiftId(tenantId, shiftId) {
      const rows = await db
        .select()
        .from(tickets)
        .where(and(eq(tickets.tenantId, tenantId), eq(tickets.cashShiftId, shiftId), notDeleted(tickets)))
        .orderBy(asc(tickets.createdAt));
      return rows as Ticket[];
    },
    async listByTenant(tenantId, limit) {
      const rows = await db
        .select()
        .from(tickets)
        .where(and(eq(tickets.tenantId, tenantId), notDeleted(tickets)))
        .orderBy(desc(tickets.createdAt))
        .limit(limit ?? 1000);
      return rows as Ticket[];
    },
    async listUpdatedSince(tenantId, cursor, limit) {
      const where =
        cursor === null
          ? eq(tickets.tenantId, tenantId)
          : and(
              eq(tickets.tenantId, tenantId),
              or(
                gt(tickets.updatedAt, cursor.updatedAt),
                and(eq(tickets.updatedAt, cursor.updatedAt), gt(tickets.id, cursor.id)),
              ),
            );
      const rows = await db
        .select()
        .from(tickets)
        .where(where)
        .orderBy(asc(tickets.updatedAt), asc(tickets.id))
        .limit(limit);
      return rows as Ticket[];
    },
    async insert(ticket) {
      await db.insert(tickets).values({
        id: ticket.id,
        tenantId: ticket.tenantId,
        tripId: ticket.tripId,
        branchId: ticket.branchId,
        saleGroupId: ticket.saleGroupId,
        saleIdempotencyKey: ticket.saleIdempotencyKey,
        cashShiftId: ticket.cashShiftId,
        folio: ticket.folio,
        seatNumber: ticket.seatNumber,
        originStopId: ticket.originStopId,
        destinationStopId: ticket.destinationStopId,
        passengerName: ticket.passengerName,
        passengerPhone: ticket.passengerPhone,
        passengerType: ticket.passengerType,
        priceCents: ticket.priceCents,
        taxRateBps: ticket.taxRateBps,
        taxCents: ticket.taxCents,
        paymentMethod: ticket.paymentMethod,
        paymentStatus: ticket.paymentStatus,
        saleChannel: ticket.saleChannel,
        status: ticket.status,
        conflictFlag: ticket.conflictFlag,
        qrToken: ticket.qrToken,
        boardedAt: ticket.boardedAt,
        terminalId: ticket.terminalId,
        createdByUserId: ticket.createdByUserId,
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
        deletedAt: ticket.deletedAt,
      });
    },
    async update(tenantId, id, patch: TicketPatch) {
      await db
        .update(tickets)
        .set(patch)
        .where(and(eq(tickets.tenantId, tenantId), eq(tickets.id, id), notDeleted(tickets)));
    },
  };

  const cashShiftRepo: CashShiftRepository = {
    async findById(tenantId, id) {
      const rows = await db
        .select()
        .from(cashShifts)
        .where(and(eq(cashShifts.tenantId, tenantId), eq(cashShifts.id, id), notDeleted(cashShifts)))
        .limit(1);
      return (rows[0] as CashShift | undefined) ?? null;
    },
    async findOpenByTerminal(tenantId, terminalId) {
      const rows = await db
        .select()
        .from(cashShifts)
        .where(
          and(
            eq(cashShifts.tenantId, tenantId),
            eq(cashShifts.terminalId, terminalId),
            isNull(cashShifts.closedAt),
            notDeleted(cashShifts),
          ),
        )
        .orderBy(desc(cashShifts.openedAt))
        .limit(1);
      return (rows[0] as CashShift | undefined) ?? null;
    },
    async listByTenant(tenantId) {
      const rows = await db
        .select()
        .from(cashShifts)
        .where(and(eq(cashShifts.tenantId, tenantId), notDeleted(cashShifts)))
        .orderBy(desc(cashShifts.openedAt));
      return rows as CashShift[];
    },
    async insert(shift) {
      await db.insert(cashShifts).values(shift);
    },
    async close(tenantId, id, patch: CashShiftClosePatch) {
      await db
        .update(cashShifts)
        .set(patch)
        .where(and(eq(cashShifts.tenantId, tenantId), eq(cashShifts.id, id), notDeleted(cashShifts)));
    },
    async markBackupExported(tenantId, id, backupExported, updatedAt) {
      await db
        .update(cashShifts)
        .set({ backupExported, updatedAt })
        .where(and(eq(cashShifts.tenantId, tenantId), eq(cashShifts.id, id), notDeleted(cashShifts)));
    },
  };

  const liquidationRepo: TripLiquidationRepository = {
    async findByTripId(tenantId, tripId) {
      const rows = await db
        .select()
        .from(tripLiquidations)
        .where(
          and(
            eq(tripLiquidations.tenantId, tenantId),
            eq(tripLiquidations.tripId, tripId),
            notDeleted(tripLiquidations),
          ),
        )
        .limit(1);
      return (rows[0] as TripLiquidation | undefined) ?? null;
    },
    async listByTenant(tenantId) {
      const rows = await db
        .select()
        .from(tripLiquidations)
        .where(and(eq(tripLiquidations.tenantId, tenantId), notDeleted(tripLiquidations)))
        .orderBy(desc(tripLiquidations.createdAt));
      return rows as TripLiquidation[];
    },
    async insert(liquidation) {
      await db.insert(tripLiquidations).values(liquidation);
    },
  };

  const counterRepo: CounterRepository = {
    async nextValue(tenantId, key) {
      const rows = await db
        .insert(counters)
        .values({ tenantId, key, value: 1 })
        .onConflictDoUpdate({
          target: [counters.tenantId, counters.key],
          set: { value: sql`${counters.value} + 1` },
        })
        .returning({ value: counters.value });
      return rows[0]?.value ?? 1;
    },
  };

  const auditRepo: AuditLogRepository = {
    async append(entry: AuditLog) {
      await db.insert(auditLogs).values(entry);
    },
    async listByTenant(tenantId, limit) {
      const rows = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.tenantId, tenantId))
        .orderBy(desc(auditLogs.createdAt))
        .limit(limit ?? 500);
      return rows as AuditLog[];
    },
  };

  const refreshTokenRepo: RefreshTokenRepository = {
    async findByTokenHash(tokenHash) {
      const rows = await db
        .select()
        .from(refreshTokens)
        .where(and(eq(refreshTokens.tokenHash, tokenHash), notDeleted(refreshTokens)))
        .limit(1);
      return (rows[0] as RefreshToken | undefined) ?? null;
    },
    async insert(token) {
      await db.insert(refreshTokens).values(token);
    },
    async markRotated(tenantId, id, patch: RefreshTokenRotationPatch) {
      await db
        .update(refreshTokens)
        .set(patch)
        .where(and(eq(refreshTokens.tenantId, tenantId), eq(refreshTokens.id, id), notDeleted(refreshTokens)));
    },
    async revokeFamily(tenantId, familyId, revokedAt, reason, updatedAt) {
      await db
        .update(refreshTokens)
        .set({ revokedAt, revokedReason: reason, updatedAt })
        .where(
          and(
            eq(refreshTokens.tenantId, tenantId),
            eq(refreshTokens.familyId, familyId),
            isNull(refreshTokens.revokedAt),
            notDeleted(refreshTokens),
          ),
        );
    },
  };

  return {
    tenants: tenantRepo,
    branches: branchRepo,
    users: userRepo,
    routes: routeRepo,
    vehicles: vehicleRepo,
    trips: tripRepo,
    tickets: ticketRepo,
    cashShifts: cashShiftRepo,
    liquidations: liquidationRepo,
    counters: counterRepo,
    auditLogs: auditRepo,
    refreshTokens: refreshTokenRepo,
  };
}
