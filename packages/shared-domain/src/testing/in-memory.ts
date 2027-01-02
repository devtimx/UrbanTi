import type {
  AuditLog,
  Branch,
  CashShift,
  Driver,
  RefreshToken,
  Route,
  RouteFare,
  RouteStop,
  Tenant,
  Ticket,
  Trip,
  TripLiquidation,
  User,
  Vehicle,
} from '../types';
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
  TicketPatch,
  TicketRepository,
  TenantRepository,
  TripLiquidationRepository,
  TripRepository,
  TripStatusPatch,
  UnitOfWork,
  UserRepository,
  VehicleRepository,
} from '../ports';

export interface InMemoryStore {
  tenants: Tenant[];
  branches: Branch[];
  users: User[];
  routes: Route[];
  stops: RouteStop[];
  fares: RouteFare[];
  vehicles: Vehicle[];
  drivers: Driver[];
  trips: Trip[];
  tickets: Ticket[];
  cashShifts: CashShift[];
  liquidations: TripLiquidation[];
  auditLogs: AuditLog[];
  refreshTokens: RefreshToken[];
  counters: Map<string, number>;
}

export function createInMemoryStore(): InMemoryStore {
  return {
    tenants: [],
    branches: [],
    users: [],
    routes: [],
    stops: [],
    fares: [],
    vehicles: [],
    drivers: [],
    trips: [],
    tickets: [],
    cashShifts: [],
    liquidations: [],
    auditLogs: [],
    refreshTokens: [],
    counters: new Map(),
  };
}

function notDeleted<T extends { deletedAt: string | null }>(row: T): boolean {
  return row.deletedAt === null;
}

export function createInMemoryRepositories(store: InMemoryStore): Repositories {
  const tenants: TenantRepository = {
    async findById(id) {
      return store.tenants.find((row) => row.id === id && notDeleted(row)) ?? null;
    },
  };

  const branches: BranchRepository = {
    async findById(tenantId, id) {
      return store.branches.find((row) => row.tenantId === tenantId && row.id === id && notDeleted(row)) ?? null;
    },
    async findByCode(tenantId, code) {
      return store.branches.find((row) => row.tenantId === tenantId && row.code === code && notDeleted(row)) ?? null;
    },
    async findByRouteStop(tenantId, routeStopId) {
      return (
        store.branches.find(
          (row) => row.tenantId === tenantId && row.routeStopId === routeStopId && row.isActive && notDeleted(row),
        ) ?? null
      );
    },
    async listByTenant(tenantId) {
      return store.branches.filter((row) => row.tenantId === tenantId && notDeleted(row));
    },
    async markLastSeen(tenantId, id, lastSeenAt) {
      const branch = store.branches.find((row) => row.tenantId === tenantId && row.id === id && notDeleted(row));
      if (branch) branch.lastSeenAt = lastSeenAt;
    },
  };

  const users: UserRepository = {
    async findById(tenantId, id) {
      return store.users.find((row) => row.tenantId === tenantId && row.id === id && notDeleted(row)) ?? null;
    },
    async listByTenant(tenantId) {
      return store.users.filter((row) => row.tenantId === tenantId && notDeleted(row));
    },
  };

  const routes: RouteRepository = {
    async findById(tenantId, id) {
      return store.routes.find((row) => row.tenantId === tenantId && row.id === id && notDeleted(row)) ?? null;
    },
    async listByTenant(tenantId) {
      return store.routes.filter((row) => row.tenantId === tenantId && notDeleted(row));
    },
    async findStopsByRoute(tenantId, routeId) {
      return store.stops.filter((row) => row.tenantId === tenantId && row.routeId === routeId && notDeleted(row));
    },
    async findFaresByRoute(tenantId, routeId) {
      return store.fares.filter((row) => row.tenantId === tenantId && row.routeId === routeId && notDeleted(row));
    },
  };

  const vehicles: VehicleRepository = {
    async findById(tenantId, id) {
      return store.vehicles.find((row) => row.tenantId === tenantId && row.id === id && notDeleted(row)) ?? null;
    },
    async listByTenant(tenantId) {
      return store.vehicles.filter((row) => row.tenantId === tenantId && notDeleted(row));
    },
  };

  const trips: TripRepository = {
    async findById(tenantId, id) {
      return store.trips.find((row) => row.tenantId === tenantId && row.id === id && notDeleted(row)) ?? null;
    },
    async listByTenant(tenantId) {
      return store.trips.filter((row) => row.tenantId === tenantId && notDeleted(row));
    },
    async listByDate(tenantId, departureDate) {
      return store.trips.filter(
        (row) => row.tenantId === tenantId && row.departureDate === departureDate && notDeleted(row),
      );
    },
    async updateStatus(tenantId, tripId, status, patch: TripStatusPatch) {
      const trip = store.trips.find((row) => row.tenantId === tenantId && row.id === tripId && notDeleted(row));
      if (!trip) return;
      trip.status = status;
      if (patch.departedAt !== undefined) trip.departedAt = patch.departedAt;
      if (patch.arrivedAt !== undefined) trip.arrivedAt = patch.arrivedAt;
      trip.updatedAt = patch.updatedAt;
    },
  };

  const tickets: TicketRepository = {
    async findById(tenantId, id) {
      return store.tickets.find((row) => row.tenantId === tenantId && row.id === id && notDeleted(row)) ?? null;
    },
    async findByIdIncludingDeleted(tenantId, id) {
      return store.tickets.find((row) => row.tenantId === tenantId && row.id === id) ?? null;
    },
    async listByTrip(tenantId, tripId) {
      return store.tickets.filter((row) => row.tenantId === tenantId && row.tripId === tripId && notDeleted(row));
    },
    async findBySaleIdempotencyKey(tenantId, key) {
      return store.tickets.filter(
        (row) => row.tenantId === tenantId && row.saleIdempotencyKey === key && notDeleted(row),
      );
    },
    async findByShiftId(tenantId, shiftId) {
      return store.tickets.filter((row) => row.tenantId === tenantId && row.cashShiftId === shiftId && notDeleted(row));
    },
    async listByTenant(tenantId, limit) {
      const rows = store.tickets.filter((row) => row.tenantId === tenantId && notDeleted(row));
      return limit ? rows.slice(0, limit) : rows;
    },
    async listUpdatedSince(tenantId, cursor, limit) {
      return store.tickets
        .filter((row) => row.tenantId === tenantId)
        .filter(
          (row) =>
            cursor === null ||
            row.updatedAt > cursor.updatedAt ||
            (row.updatedAt === cursor.updatedAt && row.id > cursor.id),
        )
        .sort((left, right) => {
          if (left.updatedAt !== right.updatedAt) return left.updatedAt < right.updatedAt ? -1 : 1;
          if (left.id === right.id) return 0;
          return left.id < right.id ? -1 : 1;
        })
        .slice(0, limit);
    },
    async insert(ticket) {
      store.tickets.push({ ...ticket });
    },
    async update(tenantId, id, patch: TicketPatch) {
      const ticket = store.tickets.find((row) => row.tenantId === tenantId && row.id === id && notDeleted(row));
      if (ticket) Object.assign(ticket, patch);
    },
  };

  const cashShifts: CashShiftRepository = {
    async findById(tenantId, id) {
      return store.cashShifts.find((row) => row.tenantId === tenantId && row.id === id && notDeleted(row)) ?? null;
    },
    async findOpenByTerminal(tenantId, terminalId) {
      return (
        store.cashShifts.find(
          (row) => row.tenantId === tenantId && row.terminalId === terminalId && row.closedAt === null && notDeleted(row),
        ) ?? null
      );
    },
    async listByTenant(tenantId) {
      return store.cashShifts.filter((row) => row.tenantId === tenantId && notDeleted(row));
    },
    async insert(shift) {
      store.cashShifts.push({ ...shift });
    },
    async close(tenantId, id, patch: CashShiftClosePatch) {
      const shift = store.cashShifts.find((row) => row.tenantId === tenantId && row.id === id && notDeleted(row));
      if (!shift) return;
      shift.closedAt = patch.closedAt;
      shift.expectedCashCents = patch.expectedCashCents;
      shift.declaredCashCents = patch.declaredCashCents;
      shift.notes = patch.notes;
      if (patch.backupExported !== undefined) shift.backupExported = patch.backupExported;
      shift.updatedAt = patch.updatedAt;
    },
    async markBackupExported(tenantId, id, backupExported, updatedAt) {
      const shift = store.cashShifts.find((row) => row.tenantId === tenantId && row.id === id && notDeleted(row));
      if (!shift) return;
      shift.backupExported = backupExported;
      shift.updatedAt = updatedAt;
    },
  };

  const liquidations: TripLiquidationRepository = {
    async findByTripId(tenantId, tripId) {
      return (
        store.liquidations.find((row) => row.tenantId === tenantId && row.tripId === tripId && notDeleted(row)) ?? null
      );
    },
    async listByTenant(tenantId) {
      return store.liquidations.filter((row) => row.tenantId === tenantId && notDeleted(row));
    },
    async insert(liquidation) {
      store.liquidations.push({ ...liquidation });
    },
  };

  const counters: CounterRepository = {
    async nextValue(tenantId, key) {
      const compositeKey = `${tenantId}:${key}`;
      const next = (store.counters.get(compositeKey) ?? 0) + 1;
      store.counters.set(compositeKey, next);
      return next;
    },
  };

  const auditLogs: AuditLogRepository = {
    async append(entry) {
      store.auditLogs.push({ ...entry });
    },
    async listByTenant(tenantId, limit) {
      const rows = store.auditLogs.filter((row) => row.tenantId === tenantId);
      return limit ? rows.slice(0, limit) : rows;
    },
  };

  const refreshTokens: RefreshTokenRepository = {
    async findByTokenHash(tokenHash) {
      return store.refreshTokens.find((row) => row.tokenHash === tokenHash && notDeleted(row)) ?? null;
    },
    async insert(token) {
      store.refreshTokens.push({ ...token });
    },
    async markRotated(tenantId, id, patch: RefreshTokenRotationPatch) {
      const token = store.refreshTokens.find((row) => row.tenantId === tenantId && row.id === id && notDeleted(row));
      if (!token) return;
      Object.assign(token, patch);
    },
    async revokeFamily(tenantId, familyId, revokedAt, reason, updatedAt) {
      for (const token of store.refreshTokens) {
        if (token.tenantId !== tenantId || token.familyId !== familyId || token.revokedAt !== null) continue;
        token.revokedAt = revokedAt;
        token.revokedReason = reason;
        token.updatedAt = updatedAt;
      }
    },
  };

  return {
    tenants,
    branches,
    users,
    routes,
    vehicles,
    trips,
    tickets,
    cashShifts,
    liquidations,
    counters,
    auditLogs,
    refreshTokens,
  };
}

/**
 * Serializes transactions with a promise queue to emulate SQLite's
 * BEGIN IMMEDIATE write serialization in tests.
 */
export function createInMemoryUnitOfWork(store: InMemoryStore): UnitOfWork {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    transaction<T>(work: (repos: Repositories) => Promise<T>): Promise<T> {
      const run = queue.then(
        () => work(createInMemoryRepositories(store)),
        () => work(createInMemoryRepositories(store)),
      );
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    read<T>(work: (repos: Repositories) => Promise<T>): Promise<T> {
      return work(createInMemoryRepositories(store));
    },
  };
}
