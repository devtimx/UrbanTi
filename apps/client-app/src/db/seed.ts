import { eq } from 'drizzle-orm';
import type { Branch, RouteFare, RouteStop, SeatLayout } from '@urbanti/shared-domain';
import { createSprinter19Layout, createUrvan15Layout } from '@urbanti/shared-domain';
import type { AppDatabase } from './client';
import type { SqliteExecutor } from './executor';
import {
  branches,
  drivers,
  routeFares,
  routeStops,
  routes,
  tenants,
  trips,
  users,
  vehicles,
} from './schema/sqlite';

export const SEED_TENANT_ID = '01900000-0000-7000-8000-000000000001';
export const SEED_OWNER_ID = '01900000-0000-7000-8000-000000000101';
export const SEED_DISPATCHER_ID = '01900000-0000-7000-8000-000000000102';
export const SEED_DRIVER_ID = '01900000-0000-7000-8000-000000000103';
export const SEED_DRIVER_USER_ID = '01900000-0000-7000-8000-000000000104';
export const SEED_ROUTE_FIXED_ID = '01900000-0000-7000-8000-000000000201';
export const SEED_ROUTE_FILL_ID = '01900000-0000-7000-8000-000000000202';
export const SEED_VEHICLE_URVAN_ID = '01900000-0000-7000-8000-000000000301';
export const SEED_VEHICLE_SPRINTER_ID = '01900000-0000-7000-8000-000000000302';

export const SEED_STOP_IDS = {
  s0: '01900000-0000-7000-8000-000000000401',
  s1: '01900000-0000-7000-8000-000000000402',
  s2: '01900000-0000-7000-8000-000000000403',
  s3: '01900000-0000-7000-8000-000000000404',
  f0: '01900000-0000-7000-8000-000000000411',
  f1: '01900000-0000-7000-8000-000000000412',
} as const;

/** Five seeded branches (SUC-01..SUC-05) bound to route stops for multi-branch sync. */
export const SEED_BRANCH_IDS = {
  s0: '01900000-0000-7000-8000-000000000801',
  s1: '01900000-0000-7000-8000-000000000802',
  s2: '01900000-0000-7000-8000-000000000803',
  s3: '01900000-0000-7000-8000-000000000804',
  f0: '01900000-0000-7000-8000-000000000805',
} as const;

export const SEED_TRIP_FIXED_AM_ID = '01900000-0000-7000-8000-000000000501';
export const SEED_TRIP_FIXED_NOON_ID = '01900000-0000-7000-8000-000000000502';
export const SEED_TRIP_FIXED_PM_ID = '01900000-0000-7000-8000-000000000503';
export const SEED_TRIP_FIXED_TOMORROW_ID = '01900000-0000-7000-8000-000000000504';
export const SEED_TRIP_FILL_ID = '01900000-0000-7000-8000-000000000511';

/** Demo-only PINs for the first-run seed; replace with real user enrollment before production. */
export const SEED_DEMO_PINS = {
  owner: '246810',
  dispatcher: '135790',
  driver: '112233',
} as const;

/** Precomputed PBKDF2-SHA256 (600k iterations) hashes for the demo PINs above. */
const SEED_DEMO_PIN_HASHES = {
  owner: 'pbkdf2_sha256$600000$ms3MAiprxKci36mMBgUfCA==$RycwdJ9tq7zJOWux1o5ivrAVElSMPJyI4NZyLYlgvKI=',
  dispatcher: 'pbkdf2_sha256$600000$pB4JbZwLAWc9+haoNxv3vQ==$NVEhQsuzmDjeqlSScuz8dQy2O/qDVr8BfliV/MuV4Os=',
  driver: 'pbkdf2_sha256$600000$nr6M9NzXGlbxI3f7O8o0Rw==$AvDUoBt2REqwGhXNOS6ooSxHWz4zxQ19lG7Z126+yDo=',
} as const;

function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function addDaysLocal(date: Date, days: number): Date {
  const copy = new Date(date.getTime());
  copy.setDate(copy.getDate() + days);
  return copy;
}

/** Demo catalog for first-run offline operation (Phase 1). Idempotent. */
export async function seedDatabase(
  executor: SqliteExecutor,
  db: AppDatabase,
  options: { now?: Date; today?: string } = {},
): Promise<boolean> {
  const existing = await db.select({ id: tenants.id }).from(tenants).limit(1);
  if (existing.length > 0) return false;

  const now = options.now ?? new Date();
  const today = options.today ?? formatLocalDate(now);
  const tomorrow = formatLocalDate(addDaysLocal(new Date(`${today}T12:00:00`), 1));
  const ts = now.toISOString();

  const base = (id: string) => ({
    id,
    tenantId: SEED_TENANT_ID,
    createdAt: ts,
    updatedAt: ts,
    deletedAt: null,
  });

  const urvanLayout: SeatLayout = createUrvan15Layout();
  const sprinterLayout: SeatLayout = createSprinter19Layout();

  const fixedStops = [
    { key: 's0', name: 'Morelia', order: 0, minutes: 0 },
    { key: 's1', name: 'Cointzio', order: 1, minutes: 20 },
    { key: 's2', name: 'Tiripetio', order: 2, minutes: 40 },
    { key: 's3', name: 'Patzcuaro', order: 3, minutes: 60 },
  ] as const;
  const fillStops = [
    { key: 'f0', name: 'Quiroga', order: 0, minutes: 0 },
    { key: 'f1', name: 'Zamora', order: 1, minutes: 120 },
  ] as const;

  // Stops are inserted first without a branch to break the circular FK with
  // `branches.route_stop_id`; the booth link is applied right after branching.
  const stopRows: RouteStop[] = [
    ...fixedStops.map((stop) => ({
      ...base(SEED_STOP_IDS[stop.key]),
      routeId: SEED_ROUTE_FIXED_ID,
      branchId: null,
      stopName: stop.name,
      stopOrder: stop.order,
      estimatedMinutesFromOrigin: stop.minutes,
    })),
    ...fillStops.map((stop) => ({
      ...base(SEED_STOP_IDS[stop.key]),
      routeId: SEED_ROUTE_FILL_ID,
      branchId: null,
      stopName: stop.name,
      stopOrder: stop.order,
      estimatedMinutesFromOrigin: stop.minutes,
    })),
  ];

  const branchRows: Branch[] = [
    {
      ...base(SEED_BRANCH_IDS.s0),
      code: 'SUC-01',
      name: 'Terminal Matriz Morelia',
      routeStopId: SEED_STOP_IDS.s0,
      address: 'Morelia, Michoacan',
      isMainHub: true,
      lastSeenAt: null,
      isActive: true,
    },
    {
      ...base(SEED_BRANCH_IDS.s1),
      code: 'SUC-02',
      name: 'Sucursal Cointzio',
      routeStopId: SEED_STOP_IDS.s1,
      address: 'Cointzio, Michoacan',
      isMainHub: false,
      lastSeenAt: null,
      isActive: true,
    },
    {
      ...base(SEED_BRANCH_IDS.s2),
      code: 'SUC-03',
      name: 'Sucursal Tiripetio',
      routeStopId: SEED_STOP_IDS.s2,
      address: 'Tiripetio, Michoacan',
      isMainHub: false,
      lastSeenAt: null,
      isActive: true,
    },
    {
      ...base(SEED_BRANCH_IDS.s3),
      code: 'SUC-04',
      name: 'Sucursal Patzcuaro',
      routeStopId: SEED_STOP_IDS.s3,
      address: 'Patzcuaro, Michoacan',
      isMainHub: false,
      lastSeenAt: null,
      isActive: true,
    },
    {
      ...base(SEED_BRANCH_IDS.f0),
      code: 'SUC-05',
      name: 'Sucursal Quiroga',
      routeStopId: SEED_STOP_IDS.f0,
      address: 'Quiroga, Michoacan',
      isMainHub: false,
      lastSeenAt: null,
      isActive: true,
    },
  ];
  const stopBranchLinks: Array<[string, string]> = [
    [SEED_STOP_IDS.s0, SEED_BRANCH_IDS.s0],
    [SEED_STOP_IDS.s1, SEED_BRANCH_IDS.s1],
    [SEED_STOP_IDS.s2, SEED_BRANCH_IDS.s2],
    [SEED_STOP_IDS.s3, SEED_BRANCH_IDS.s3],
    [SEED_STOP_IDS.f0, SEED_BRANCH_IDS.f0],
  ];

  const fixedMatrix: Array<[number, number, number]> = [
    [0, 1, 2500],
    [1, 2, 2000],
    [2, 3, 2200],
    [0, 2, 4200],
    [1, 3, 4000],
    [0, 3, 6000],
  ];
  const tiers: Array<{ passengerType: RouteFare['passengerType']; bps: number }> = [
    { passengerType: 'ADULT', bps: 10000 },
    { passengerType: 'CHILD', bps: 5000 },
    { passengerType: 'INAPAM', bps: 6000 },
    { passengerType: 'STUDENT', bps: 8000 },
  ];
  const fixedStopIds = [SEED_STOP_IDS.s0, SEED_STOP_IDS.s1, SEED_STOP_IDS.s2, SEED_STOP_IDS.s3];
  const fareRows: RouteFare[] = [];
  let fareSeq = 0;
  for (const [from, to, adultPrice] of fixedMatrix) {
    for (const tier of tiers) {
      fareRows.push({
        ...base(`01900000-0000-7000-8000-0000000006${String(++fareSeq).padStart(2, '0')}`),
        routeId: SEED_ROUTE_FIXED_ID,
        originStopId: fixedStopIds[from]!,
        destinationStopId: fixedStopIds[to]!,
        passengerType: tier.passengerType,
        priceCents: Math.round((adultPrice * tier.bps) / 10000),
        taxRateBps: 1600,
      });
    }
  }
  for (const tier of tiers) {
    fareRows.push({
      ...base(`01900000-0000-7000-8000-0000000006${String(++fareSeq).padStart(2, '0')}`),
      routeId: SEED_ROUTE_FILL_ID,
      originStopId: SEED_STOP_IDS.f0,
      destinationStopId: SEED_STOP_IDS.f1,
      passengerType: tier.passengerType,
      priceCents: Math.round((5000 * tier.bps) / 10000),
      taxRateBps: 0,
    });
  }

  await executor.transaction(async () => {
    await db.insert(tenants).values({
      id: SEED_TENANT_ID,
      businessName: 'Transportes Sierra Azul S.A. de C.V.',
      commercialName: 'Sierra Azul',
      rfc: 'TSA010101ABC',
      logoUrl: null,
      primaryColor: '#2563EB',
      syncEndpointUrl: null,
      activePaymentGateways: ['mercadopago', 'conekta'],
      createdAt: ts,
      updatedAt: ts,
      deletedAt: null,
    });

    await db.insert(users).values([
      {
        ...base(SEED_OWNER_ID),
        fullName: 'Laura Mendoza',
        role: 'OWNER',
        pinHash: SEED_DEMO_PIN_HASHES.owner,
        isActive: true,
      },
      {
        ...base(SEED_DISPATCHER_ID),
        fullName: 'Ana Torres',
        role: 'DISPATCHER',
        pinHash: SEED_DEMO_PIN_HASHES.dispatcher,
        isActive: true,
      },
      {
        ...base(SEED_DRIVER_USER_ID),
        fullName: 'Luis Ramirez',
        role: 'DRIVER',
        pinHash: SEED_DEMO_PIN_HASHES.driver,
        isActive: true,
      },
    ]);

    await db.insert(drivers).values({
      ...base(SEED_DRIVER_ID),
      fullName: 'Luis Ramirez',
      licenseNumber: 'LIC-MICH-20451',
      phone: '4431234567',
      isActive: true,
    });

    await db.insert(routes).values([
      {
        ...base(SEED_ROUTE_FIXED_ID),
        name: 'Morelia - Patzcuaro',
        originName: 'Morelia',
        destinationName: 'Patzcuaro',
        scheduleMode: 'FIXED_SCHEDULE',
        allowsIntermediateStops: true,
        minPassengersToDepart: 2,
        fixedScheduleCutoffMinutes: 15,
        driverCommissionBps: 1000,
        isActive: true,
      },
      {
        ...base(SEED_ROUTE_FILL_ID),
        name: 'Quiroga - Zamora',
        originName: 'Quiroga',
        destinationName: 'Zamora',
        scheduleMode: 'FILL_CAPACITY',
        allowsIntermediateStops: false,
        minPassengersToDepart: 8,
        fixedScheduleCutoffMinutes: 0,
        driverCommissionBps: 1000,
        isActive: true,
      },
    ]);

    await db.insert(routeStops).values(stopRows);
    await db.insert(branches).values(branchRows);
    for (const [stopId, branchId] of stopBranchLinks) {
      await db
        .update(routeStops)
        .set({ branchId })
        .where(eq(routeStops.id, stopId));
    }
    await db.insert(routeFares).values(fareRows);

    await db.insert(vehicles).values([
      {
        ...base(SEED_VEHICLE_URVAN_ID),
        economicNumber: 'U-14',
        plateNumber: 'ABC-123-D',
        model: 'Nissan Urvan NV350',
        seatLayout: urvanLayout,
        totalSeats: 15,
      },
      {
        ...base(SEED_VEHICLE_SPRINTER_ID),
        economicNumber: 'U-20',
        plateNumber: 'XYZ-987-F',
        model: 'Mercedes Sprinter',
        seatLayout: sprinterLayout,
        totalSeats: 19,
      },
    ]);

    await db.insert(trips).values([
      {
        ...base(SEED_TRIP_FIXED_AM_ID),
        routeId: SEED_ROUTE_FIXED_ID,
        vehicleId: SEED_VEHICLE_URVAN_ID,
        driverId: SEED_DRIVER_ID,
        departureDate: today,
        scheduledTime: '08:30',
        mode: 'FIXED_SCHEDULE',
        status: 'SCHEDULED',
        departedAt: null,
        arrivedAt: null,
      },
      {
        ...base(SEED_TRIP_FIXED_NOON_ID),
        routeId: SEED_ROUTE_FIXED_ID,
        vehicleId: SEED_VEHICLE_URVAN_ID,
        driverId: SEED_DRIVER_ID,
        departureDate: today,
        scheduledTime: '12:30',
        mode: 'FIXED_SCHEDULE',
        status: 'SCHEDULED',
        departedAt: null,
        arrivedAt: null,
      },
      {
        ...base(SEED_TRIP_FIXED_PM_ID),
        routeId: SEED_ROUTE_FIXED_ID,
        vehicleId: SEED_VEHICLE_URVAN_ID,
        driverId: SEED_DRIVER_ID,
        departureDate: today,
        scheduledTime: '16:00',
        mode: 'FIXED_SCHEDULE',
        status: 'SCHEDULED',
        departedAt: null,
        arrivedAt: null,
      },
      {
        ...base(SEED_TRIP_FIXED_TOMORROW_ID),
        routeId: SEED_ROUTE_FIXED_ID,
        vehicleId: SEED_VEHICLE_URVAN_ID,
        driverId: SEED_DRIVER_ID,
        departureDate: tomorrow,
        scheduledTime: '08:30',
        mode: 'FIXED_SCHEDULE',
        status: 'SCHEDULED',
        departedAt: null,
        arrivedAt: null,
      },
      {
        ...base(SEED_TRIP_FILL_ID),
        routeId: SEED_ROUTE_FILL_ID,
        vehicleId: SEED_VEHICLE_SPRINTER_ID,
        driverId: SEED_DRIVER_ID,
        departureDate: today,
        scheduledTime: null,
        mode: 'FILL_CAPACITY',
        status: 'FORMING',
        departedAt: null,
        arrivedAt: null,
      },
    ]);
  });

  return true;
}
