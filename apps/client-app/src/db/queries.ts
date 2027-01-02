import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import type {
  Branch,
  CashShift,
  Route,
  RouteFare,
  RouteStop,
  Tenant,
  Ticket,
  Trip,
  User,
  Vehicle,
} from '@urbanti/shared-domain';
import type { AppDatabase } from './client';
import {
  branches,
  cashShifts,
  drivers,
  routes,
  routeFares,
  routeStops,
  tenants,
  tickets,
  trips,
  users,
  vehicles,
} from './schema/sqlite';

export interface TripBoardItem {
  trip: Trip;
  route: Route;
  vehicle: Vehicle;
  driverName: string | null;
  stops: RouteStop[];
  fares: RouteFare[];
  tickets: Ticket[];
}

export interface OperatorSummary {
  id: string;
  fullName: string;
  role: User['role'];
}

function isActive<T extends { deletedAt: string | null }>(row: T): boolean {
  return row.deletedAt === null;
}

/**
 * Read model for the POS board. Tenant-scoped at every query so a terminal
 * never renders trips, vehicles or tickets belonging to another company.
 */
export async function loadTripBoard(
  db: AppDatabase,
  tenantId: string,
  departureDate: string,
): Promise<TripBoardItem[]> {
  const tripRows = (await db
    .select()
    .from(trips)
    .where(and(eq(trips.tenantId, tenantId), eq(trips.departureDate, departureDate)))
    .orderBy(asc(trips.scheduledTime), asc(trips.createdAt))) as Trip[];

  const [routeRows, vehicleRows, stopRows, fareRows, ticketRows, driverRows] = await Promise.all([
    db.select().from(routes).where(eq(routes.tenantId, tenantId)).orderBy(asc(routes.name)),
    db.select().from(vehicles).where(eq(vehicles.tenantId, tenantId)),
    db.select().from(routeStops).where(eq(routeStops.tenantId, tenantId)).orderBy(asc(routeStops.stopOrder)),
    db.select().from(routeFares).where(eq(routeFares.tenantId, tenantId)),
    db.select().from(tickets).where(eq(tickets.tenantId, tenantId)).orderBy(asc(tickets.createdAt)),
    db.select().from(drivers).where(eq(drivers.tenantId, tenantId)),
  ]);

  const routeById = new Map((routeRows as Route[]).filter(isActive).map((route) => [route.id, route]));
  const vehicleById = new Map((vehicleRows as Vehicle[]).filter(isActive).map((vehicle) => [vehicle.id, vehicle]));
  const driverById = new Map(driverRows.filter(isActive).map((driver) => [driver.id, driver.fullName]));
  const activeTickets = (ticketRows as Ticket[]).filter(isActive);

  const items: TripBoardItem[] = [];
  for (const trip of tripRows.filter(isActive)) {
    const route = routeById.get(trip.routeId);
    const vehicle = vehicleById.get(trip.vehicleId);
    if (!route || !vehicle) continue;
    items.push({
      trip,
      route,
      vehicle,
      driverName: trip.driverId ? (driverById.get(trip.driverId) ?? null) : null,
      stops: (stopRows as RouteStop[])
        .filter((stop) => isActive(stop) && stop.routeId === route.id)
        .sort((a, b) => a.stopOrder - b.stopOrder),
      fares: (fareRows as RouteFare[]).filter((fare) => isActive(fare) && fare.routeId === route.id),
      tickets: activeTickets
        .filter((ticket) => ticket.tripId === trip.id)
        .sort((a, b) => a.seatNumber - b.seatNumber),
    });
  }
  return items;
}

export async function loadTenant(db: AppDatabase, tenantId: string): Promise<Tenant | null> {
  const rows = await db
    .select()
    .from(tenants)
    .where(and(eq(tenants.id, tenantId), isNull(tenants.deletedAt)))
    .limit(1);
  return (rows[0] as Tenant | undefined) ?? null;
}

export async function listBranches(db: AppDatabase, tenantId: string): Promise<Branch[]> {
  const rows = await db
    .select()
    .from(branches)
    .where(and(eq(branches.tenantId, tenantId), isNull(branches.deletedAt)))
    .orderBy(asc(branches.code));
  return rows as Branch[];
}

export async function listOperators(db: AppDatabase, tenantId: string): Promise<OperatorSummary[]> {
  const rows = (await db
    .select()
    .from(users)
    .where(and(eq(users.tenantId, tenantId), isNull(users.deletedAt)))
    .orderBy(asc(users.fullName))) as User[];
  return rows
    .filter((user) => user.isActive && (user.role === 'OWNER' || user.role === 'DISPATCHER'))
    .map((user) => ({ id: user.id, fullName: user.fullName, role: user.role }));
}

export async function findOpenShift(
  db: AppDatabase,
  tenantId: string,
  terminalId: string,
): Promise<CashShift | null> {
  const rows = await db
    .select()
    .from(cashShifts)
    .where(
      and(
        eq(cashShifts.tenantId, tenantId),
        eq(cashShifts.terminalId, terminalId),
        isNull(cashShifts.closedAt),
        isNull(cashShifts.deletedAt),
      ),
    )
    .orderBy(desc(cashShifts.openedAt))
    .limit(1);
  return (rows[0] as CashShift | undefined) ?? null;
}

export async function listShifts(db: AppDatabase, tenantId: string, limit = 30): Promise<CashShift[]> {
  const rows = await db
    .select()
    .from(cashShifts)
    .where(and(eq(cashShifts.tenantId, tenantId), isNull(cashShifts.deletedAt)))
    .orderBy(desc(cashShifts.openedAt))
    .limit(limit);
  return rows as CashShift[];
}
