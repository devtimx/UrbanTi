import { and, asc, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type {
  AuditLogRepository,
  BranchRepository,
  CashShiftClosePatch,
  CashShiftRepository,
  CounterRepository,
  RefreshTokenRepository,
  RefreshTokenRotationPatch,
  Repositories,
  RouteRepository,
  TenantRepository,
  TicketPatch,
  TicketRepository,
  TripLiquidationRepository,
  TripRepository,
  TripStatusPatch,
  UserRepository,
  VehicleRepository,
} from '@urbanti/shared-domain';
import type { PostgresExecutor } from './client';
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
} from './schema/postgres';

const notDeleted = (table: { deletedAt: PgColumn }) => isNull(table.deletedAt);

function definedOnly<T extends object>(patch: T): Partial<T> {
  const result: Partial<T> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) result[key as keyof T] = value as T[keyof T];
  }
  return result;
}

export interface PostgresRepositoryOptions {
  /**
   * Inside a UnitOfWork transaction the trip lookup uses `FOR UPDATE` so two
   * terminals uploading tickets for the same trip are serialized by Postgres.
   */
  lockTrips?: boolean;
  /**
   * Inside a UnitOfWork transaction refresh-token lookup locks the row with
   * `FOR UPDATE`, so concurrent rotations of the same token serialize and the
   * loser deterministically observes the rotated state and triggers reuse
   * detection instead of minting a second token.
   */
  lockRefreshTokens?: boolean;
}

/** PostgreSQL implementation of every shared-domain repository port. */
export function createPostgresRepositories(
  db: PostgresExecutor,
  options: PostgresRepositoryOptions = {},
): Repositories {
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
      return rows[0] ?? null;
    },
    async findByCode(tenantId, code) {
      const rows = await db
        .select()
        .from(branches)
        .where(and(eq(branches.tenantId, tenantId), eq(branches.code, code), notDeleted(branches)))
        .limit(1);
      return rows[0] ?? null;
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
      return rows[0] ?? null;
    },
    async listByTenant(tenantId) {
      return db
        .select()
        .from(branches)
        .where(and(eq(branches.tenantId, tenantId), notDeleted(branches)))
        .orderBy(asc(branches.code));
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
      return rows[0] ?? null;
    },
    async listByTenant(tenantId) {
      return db
        .select()
        .from(users)
        .where(and(eq(users.tenantId, tenantId), notDeleted(users)))
        .orderBy(asc(users.fullName));
    },
  };

  const routeRepo: RouteRepository = {
    async findById(tenantId, id) {
      const rows = await db
        .select()
        .from(routes)
        .where(and(eq(routes.tenantId, tenantId), eq(routes.id, id), notDeleted(routes)))
        .limit(1);
      return rows[0] ?? null;
    },
    async listByTenant(tenantId) {
      return db
        .select()
        .from(routes)
        .where(and(eq(routes.tenantId, tenantId), notDeleted(routes)))
        .orderBy(asc(routes.name));
    },
    async findStopsByRoute(tenantId, routeId) {
      return db
        .select()
        .from(routeStops)
        .where(
          and(eq(routeStops.tenantId, tenantId), eq(routeStops.routeId, routeId), notDeleted(routeStops)),
        )
        .orderBy(asc(routeStops.stopOrder));
    },
    async findFaresByRoute(tenantId, routeId) {
      return db
        .select()
        .from(routeFares)
        .where(
          and(eq(routeFares.tenantId, tenantId), eq(routeFares.routeId, routeId), notDeleted(routeFares)),
        );
    },
  };

  const vehicleRepo: VehicleRepository = {
    async findById(tenantId, id) {
      const rows = await db
        .select()
        .from(vehicles)
        .where(and(eq(vehicles.tenantId, tenantId), eq(vehicles.id, id), notDeleted(vehicles)))
        .limit(1);
      return rows[0] ?? null;
    },
    async listByTenant(tenantId) {
      return db
        .select()
        .from(vehicles)
        .where(and(eq(vehicles.tenantId, tenantId), notDeleted(vehicles)))
        .orderBy(asc(vehicles.economicNumber));
    },
  };

  const tripRepo: TripRepository = {
    async findById(tenantId, id) {
      const query = db
        .select()
        .from(trips)
        .where(and(eq(trips.tenantId, tenantId), eq(trips.id, id), notDeleted(trips)))
        .limit(1);
      const rows = options.lockTrips ? await query.for('update') : await query;
      return rows[0] ?? null;
    },
    async listByTenant(tenantId) {
      return db
        .select()
        .from(trips)
        .where(and(eq(trips.tenantId, tenantId), notDeleted(trips)))
        .orderBy(asc(trips.departureDate), asc(trips.scheduledTime));
    },
    async listByDate(tenantId, departureDate) {
      return db
        .select()
        .from(trips)
        .where(
          and(eq(trips.tenantId, tenantId), eq(trips.departureDate, departureDate), notDeleted(trips)),
        )
        .orderBy(asc(trips.scheduledTime));
    },
    async updateStatus(tenantId, tripId, status, patch: TripStatusPatch) {
      await db
        .update(trips)
        .set(definedOnly({ status, ...patch }))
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
      return rows[0] ?? null;
    },
    async findByIdIncludingDeleted(tenantId, id) {
      const rows = await db
        .select()
        .from(tickets)
        .where(and(eq(tickets.tenantId, tenantId), eq(tickets.id, id)))
        .limit(1);
      return rows[0] ?? null;
    },
    async listByTrip(tenantId, tripId) {
      return db
        .select()
        .from(tickets)
        .where(and(eq(tickets.tenantId, tenantId), eq(tickets.tripId, tripId)))
        .orderBy(asc(tickets.seatNumber), asc(tickets.createdAt), asc(tickets.id));
    },
    async findBySaleIdempotencyKey(tenantId, key) {
      return db
        .select()
        .from(tickets)
        .where(and(eq(tickets.tenantId, tenantId), eq(tickets.saleIdempotencyKey, key)))
        .orderBy(asc(tickets.seatNumber));
    },
    async findByShiftId(tenantId, shiftId) {
      return db
        .select()
        .from(tickets)
        .where(and(eq(tickets.tenantId, tenantId), eq(tickets.cashShiftId, shiftId)))
        .orderBy(asc(tickets.createdAt), asc(tickets.id));
    },
    async listByTenant(tenantId, limit) {
      const query = db
        .select()
        .from(tickets)
        .where(and(eq(tickets.tenantId, tenantId), notDeleted(tickets)))
        .orderBy(desc(tickets.createdAt), desc(tickets.id));
      return limit === undefined ? query : query.limit(limit);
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
      return db
        .select()
        .from(tickets)
        .where(where)
        .orderBy(asc(tickets.updatedAt), asc(tickets.id))
        .limit(limit);
    },
    async insert(ticket) {
      await db.insert(tickets).values(ticket);
    },
    async update(tenantId, id, patch: TicketPatch) {
      const values = definedOnly(patch);
      if (Object.keys(values).length === 0) return;
      await db
        .update(tickets)
        .set(values)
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
      return rows[0] ?? null;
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
        .limit(1);
      return rows[0] ?? null;
    },
    async listByTenant(tenantId) {
      return db
        .select()
        .from(cashShifts)
        .where(and(eq(cashShifts.tenantId, tenantId), notDeleted(cashShifts)))
        .orderBy(desc(cashShifts.openedAt), desc(cashShifts.id));
    },
    async insert(shift) {
      await db.insert(cashShifts).values(shift);
    },
    async close(tenantId, id, patch: CashShiftClosePatch) {
      await db
        .update(cashShifts)
        .set(definedOnly(patch))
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
      return rows[0] ?? null;
    },
    async listByTenant(tenantId) {
      return db
        .select()
        .from(tripLiquidations)
        .where(and(eq(tripLiquidations.tenantId, tenantId), notDeleted(tripLiquidations)));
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
      const row = rows[0];
      if (!row) throw new Error('Counter upsert returned no row');
      return row.value;
    },
  };

  const auditLogRepo: AuditLogRepository = {
    async append(entry) {
      await db.insert(auditLogs).values(entry);
    },
    async listByTenant(tenantId, limit) {
      const query = db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.tenantId, tenantId))
        .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id));
      return limit === undefined ? query : query.limit(limit);
    },
  };

  const refreshTokenRepo: RefreshTokenRepository = {
    async findByTokenHash(tokenHash) {
      const query = db
        .select()
        .from(refreshTokens)
        .where(and(eq(refreshTokens.tokenHash, tokenHash), notDeleted(refreshTokens)))
        .limit(1);
      const rows = options.lockRefreshTokens ? await query.for('update') : await query;
      return rows[0] ?? null;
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
    auditLogs: auditLogRepo,
    refreshTokens: refreshTokenRepo,
  };
}
