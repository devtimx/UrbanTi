import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  AuthenticateWithPinUseCase,
  CloseCashShiftUseCase,
  DispatchTripUseCase,
  GetCashShiftReportUseCase,
  IssueRefreshTokenUseCase,
  MarkCashShiftBackupUseCase,
  OpenCashShiftUseCase,
  DeleteSyncedTicketUseCase,
  ListTicketChangesUseCase,
  PatchSyncedTicketUseCase,
  ReconcileSyncedPosTicketUseCase,
  RevokeRefreshTokenUseCase,
  RotateRefreshTokenUseCase,
  SellTicketUseCase,
  createSprinter19Layout,
  createUrvan15Layout,
  type Branch,
  type Clock,
  type DomainEvent,
  type IdGenerator,
  type PinHasher,
  type QrTokenSigner,
  type QrTokenVerifier,
  type RefreshTokenGenerator,
  type RefreshTokenHasher,
  type Route,
  type RouteFare,
  type RouteStop,
  type Tenant,
  type Ticket,
  type Trip,
  type UnitOfWork,
  type User,
  type Vehicle,
} from '../src';
import type { InMemoryStore } from '../src/testing';
import { createInMemoryStore, createInMemoryUnitOfWork } from '../src/testing';

export const TENANT_ID = 'tenant-urbanti';
export const OTHER_TENANT_ID = 'tenant-other';
export const TERMINAL_ID = 'TERM-01';
export const OWNER_ID = 'user-owner';
export const DISPATCHER_ID = 'user-dispatcher';
export const DRIVER_ID = 'user-driver';
export const INACTIVE_USER_ID = 'user-inactive';
export const TEST_PINS = {
  owner: '246810',
  dispatcher: '135790',
  driver: '112233',
  inactive: '999999',
} as const;
export const ROUTE_FIXED_ID = 'route-fixed';
export const ROUTE_FILL_ID = 'route-fill';
export const VEHICLE_URVAN_ID = 'vehicle-urvan';
export const VEHICLE_SPRINTER_ID = 'vehicle-sprinter';
export const TRIP_FIXED_ID = 'trip-fixed';
export const TRIP_FILL_ID = 'trip-fill';

export const STOP_S0 = 'stop-s0';
export const STOP_S1 = 'stop-s1';
export const STOP_S2 = 'stop-s2';
export const STOP_S3 = 'stop-s3';
export const STOP_F0 = 'stop-f0';
export const STOP_F1 = 'stop-f1';

export const BRANCH_S0_ID = 'branch-s0';
export const BRANCH_S1_ID = 'branch-s1';
export const BRANCH_S2_ID = 'branch-s2';
export const BRANCH_S3_ID = 'branch-s3';

export const FIXED_DEPARTURE_DATE = '2030-01-15';
export const FIXED_DEPARTURE_TIME = '12:00';
export const TEST_NOW = new Date(2030, 0, 15, 10, 0, 0, 0);

const TS = '2030-01-01T00:00:00.000Z';

function base(id: string, tenantId = TENANT_ID) {
  return { id, tenantId, createdAt: TS, updatedAt: TS, deletedAt: null };
}

export function createNodeQrSigner(secret: string): QrTokenSigner & QrTokenVerifier {
  const signData = (data: string) => createHmac('sha256', secret).update(data).digest('base64url');
  return {
    async sign(data: string) {
      return signData(data);
    },
    async verify(data: string, signature: string) {
      const expected = Buffer.from(signData(data));
      const actual = Buffer.from(signature);
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    },
  };
}

export interface TestHarness {
  store: InMemoryStore;
  uow: UnitOfWork;
  setNow(date: Date): void;
  now(): Date;
  ids: IdGenerator;
  pinHasher: PinHasher;
  qr: QrTokenSigner & QrTokenVerifier;
  events: DomainEvent[];
  authenticateWithPin: AuthenticateWithPinUseCase;
  issueRefreshToken: IssueRefreshTokenUseCase;
  rotateRefreshToken: RotateRefreshTokenUseCase;
  revokeRefreshToken: RevokeRefreshTokenUseCase;
  reconcileSyncedTicket: ReconcileSyncedPosTicketUseCase;
  patchSyncedTicket: PatchSyncedTicketUseCase;
  deleteSyncedTicket: DeleteSyncedTicketUseCase;
  listTicketChanges: ListTicketChangesUseCase;
  sellTicket: SellTicketUseCase;
  openShift: OpenCashShiftUseCase;
  closeShift: CloseCashShiftUseCase;
  markCashShiftBackup: MarkCashShiftBackupUseCase;
  getShiftReport: GetCashShiftReportUseCase;
  dispatchTrip: DispatchTripUseCase;
}

export function seedCatalog(store: InMemoryStore): void {
  const tenant: Tenant = {
    id: TENANT_ID,
    businessName: 'Transportes Sierra Azul S.A. de C.V.',
    commercialName: 'Sierra Azul',
    rfc: 'TSA010101ABC',
    logoUrl: null,
    primaryColor: '#2563EB',
    syncEndpointUrl: null,
    activePaymentGateways: ['mercadopago', 'conekta'],
    createdAt: TS,
    updatedAt: TS,
    deletedAt: null,
  };
  const otherTenant: Tenant = { ...tenant, id: OTHER_TENANT_ID, rfc: 'OTH010101XYZ', commercialName: 'Otra Linea' };
  store.tenants.push(tenant, otherTenant);

  const branches: Branch[] = [
    {
      ...base(BRANCH_S0_ID),
      code: TERMINAL_ID,
      name: 'Terminal Matriz Morelia',
      routeStopId: STOP_S0,
      address: 'Morelia, Michoacan',
      isMainHub: true,
      lastSeenAt: null,
      isActive: true,
    },
    {
      ...base(BRANCH_S1_ID),
      code: 'TERM-02',
      name: 'Sucursal Cointzio',
      routeStopId: STOP_S1,
      address: 'Cointzio, Michoacan',
      isMainHub: false,
      lastSeenAt: null,
      isActive: true,
    },
    {
      ...base(BRANCH_S2_ID),
      code: 'TERM-03',
      name: 'Sucursal Tiripetio',
      routeStopId: STOP_S2,
      address: 'Tiripetio, Michoacan',
      isMainHub: false,
      lastSeenAt: null,
      isActive: true,
    },
    {
      ...base(BRANCH_S3_ID),
      code: 'TERM-04',
      name: 'Sucursal Patzcuaro',
      routeStopId: STOP_S3,
      address: 'Patzcuaro, Michoacan',
      isMainHub: false,
      lastSeenAt: null,
      isActive: true,
    },
  ];
  store.branches.push(...branches);

  const users: User[] = [
    { ...base(OWNER_ID), fullName: 'Laura Mendoza', role: 'OWNER', pinHash: `hash:${TEST_PINS.owner}`, isActive: true },
    {
      ...base(DISPATCHER_ID),
      fullName: 'Ana Torres',
      role: 'DISPATCHER',
      pinHash: `hash:${TEST_PINS.dispatcher}`,
      isActive: true,
    },
    { ...base(DRIVER_ID), fullName: 'Luis Ramirez', role: 'DRIVER', pinHash: `hash:${TEST_PINS.driver}`, isActive: true },
    {
      ...base(INACTIVE_USER_ID),
      fullName: 'Usuario Baja',
      role: 'DISPATCHER',
      pinHash: `hash:${TEST_PINS.inactive}`,
      isActive: false,
    },
  ];
  store.users.push(...users);

  const fixedRoute: Route = {
    ...base(ROUTE_FIXED_ID),
    name: 'Morelia - Patzcuaro',
    originName: 'Morelia',
    destinationName: 'Patzcuaro',
    scheduleMode: 'FIXED_SCHEDULE',
    allowsIntermediateStops: true,
    minPassengersToDepart: 2,
    fixedScheduleCutoffMinutes: 15,
    driverCommissionBps: 1000,
    isActive: true,
  };
  const fillRoute: Route = {
    ...base(ROUTE_FILL_ID),
    name: 'Quiroga - Zamora',
    originName: 'Quiroga',
    destinationName: 'Zamora',
    scheduleMode: 'FILL_CAPACITY',
    allowsIntermediateStops: false,
    minPassengersToDepart: 3,
    fixedScheduleCutoffMinutes: 0,
    driverCommissionBps: 1000,
    isActive: true,
  };
  store.routes.push(fixedRoute, fillRoute);

  const stops: RouteStop[] = [
    { ...base(STOP_S0), branchId: BRANCH_S0_ID, routeId: ROUTE_FIXED_ID, stopName: 'Morelia', stopOrder: 0, estimatedMinutesFromOrigin: 0 },
    { ...base(STOP_S1), branchId: BRANCH_S1_ID, routeId: ROUTE_FIXED_ID, stopName: 'Cointzio', stopOrder: 1, estimatedMinutesFromOrigin: 20 },
    { ...base(STOP_S2), branchId: BRANCH_S2_ID, routeId: ROUTE_FIXED_ID, stopName: 'Tiripetio', stopOrder: 2, estimatedMinutesFromOrigin: 40 },
    { ...base(STOP_S3), branchId: BRANCH_S3_ID, routeId: ROUTE_FIXED_ID, stopName: 'Patzcuaro', stopOrder: 3, estimatedMinutesFromOrigin: 60 },
    { ...base(STOP_F0), branchId: null, routeId: ROUTE_FILL_ID, stopName: 'Quiroga', stopOrder: 0, estimatedMinutesFromOrigin: 0 },
    { ...base(STOP_F1), branchId: null, routeId: ROUTE_FILL_ID, stopName: 'Zamora', stopOrder: 1, estimatedMinutesFromOrigin: 120 },
  ];
  store.stops.push(...stops);

  const fixedFareMatrix: Array<[number, number, number]> = [
    [0, 1, 2500],
    [1, 2, 2000],
    [2, 3, 2200],
    [0, 2, 4200],
    [1, 3, 4000],
    [0, 3, 6000],
  ];
  const stopIds = [STOP_S0, STOP_S1, STOP_S2, STOP_S3];
  const contracts: Array<{ type: RouteFare['passengerType']; bps: number }> = [
    { type: 'ADULT', bps: 10000 },
    { type: 'CHILD', bps: 5000 },
    { type: 'INAPAM', bps: 6000 },
    { type: 'STUDENT', bps: 8000 },
  ];
  let fareSeq = 0;
  for (const [from, to, adultPrice] of fixedFareMatrix) {
    for (const { type, bps } of contracts) {
      store.fares.push({
        ...base(`fare-${++fareSeq}`),
        routeId: ROUTE_FIXED_ID,
        originStopId: stopIds[from]!,
        destinationStopId: stopIds[to]!,
        passengerType: type,
        priceCents: Math.round((adultPrice * bps) / 10000),
        taxRateBps: 1600,
      });
    }
  }
  for (const { type, bps } of contracts) {
    store.fares.push({
      ...base(`fare-fill-${++fareSeq}`),
      routeId: ROUTE_FILL_ID,
      originStopId: STOP_F0,
      destinationStopId: STOP_F1,
      passengerType: type,
      priceCents: Math.round((5000 * bps) / 10000),
      // Suburban route exempt example with 0 bps.
      taxRateBps: 0,
    });
  }

  const urvan: Vehicle = {
    ...base(VEHICLE_URVAN_ID),
    economicNumber: 'U-14',
    plateNumber: 'ABC-123-D',
    model: 'Nissan Urvan NV350',
    seatLayout: createUrvan15Layout(),
    totalSeats: 15,
  };
  const sprinter: Vehicle = {
    ...base(VEHICLE_SPRINTER_ID),
    economicNumber: 'U-20',
    plateNumber: 'XYZ-987-F',
    model: 'Mercedes Sprinter',
    seatLayout: createSprinter19Layout(),
    totalSeats: 19,
  };
  store.vehicles.push(urvan, sprinter);

  const trips: Trip[] = [
    {
      ...base(TRIP_FIXED_ID),
      routeId: ROUTE_FIXED_ID,
      vehicleId: VEHICLE_URVAN_ID,
      driverId: null,
      departureDate: FIXED_DEPARTURE_DATE,
      scheduledTime: FIXED_DEPARTURE_TIME,
      mode: 'FIXED_SCHEDULE',
      status: 'SCHEDULED',
      departedAt: null,
      arrivedAt: null,
    },
    {
      ...base(TRIP_FILL_ID),
      routeId: ROUTE_FILL_ID,
      vehicleId: VEHICLE_SPRINTER_ID,
      driverId: null,
      departureDate: FIXED_DEPARTURE_DATE,
      scheduledTime: null,
      mode: 'FILL_CAPACITY',
      status: 'FORMING',
      departedAt: null,
      arrivedAt: null,
    },
  ];
  store.trips.push(...trips);
}

export function makeHarness(): TestHarness {
  const store = createInMemoryStore();
  seedCatalog(store);
  let current = new Date(TEST_NOW.getTime());
  const clock: Clock = {
    now: () => new Date(current.getTime()),
  };
  let idSeq = 0;
  const ids: IdGenerator = {
    next: () => `01900000-0000-7000-8000-${String(++idSeq).padStart(12, '0')}`,
  };
  const qr = createNodeQrSigner('test-secret-do-not-use-in-production');
  const events: DomainEvent[] = [];
  const eventBus = {
    publish: (event: DomainEvent) => {
      events.push(event);
    },
  };
  const uow = createInMemoryUnitOfWork(store);
  const pinHasher: PinHasher = {
    async hash(pin) {
      return `hash:${pin}`;
    },
    async verify(pin, encodedHash) {
      return encodedHash === `hash:${pin}`;
    },
  };
  const refreshTokenGenerator: RefreshTokenGenerator = {
    generate: () => randomBytes(32).toString('base64url'),
  };
  const refreshTokenHasher: RefreshTokenHasher = {
    async hash(token) {
      return createHash('sha256').update(token, 'utf8').digest('hex');
    },
  };
  const refreshTokenDeps = {
    uow,
    clock,
    ids,
    generator: refreshTokenGenerator,
    hasher: refreshTokenHasher,
  };

  return {
    store,
    uow,
    setNow: (date: Date) => {
      current = new Date(date.getTime());
    },
    now: () => new Date(current.getTime()),
    ids,
    pinHasher,
    qr,
    events,
    authenticateWithPin: new AuthenticateWithPinUseCase({ uow, clock, ids, pinHasher }),
    issueRefreshToken: new IssueRefreshTokenUseCase(refreshTokenDeps),
    rotateRefreshToken: new RotateRefreshTokenUseCase(refreshTokenDeps),
    revokeRefreshToken: new RevokeRefreshTokenUseCase(refreshTokenDeps),
    reconcileSyncedTicket: new ReconcileSyncedPosTicketUseCase({ uow, clock, ids, qrSigner: qr, events: eventBus }),
    patchSyncedTicket: new PatchSyncedTicketUseCase({ uow, clock, ids }),
    deleteSyncedTicket: new DeleteSyncedTicketUseCase({ uow, clock, ids }),
    listTicketChanges: new ListTicketChangesUseCase({ uow }),
    sellTicket: new SellTicketUseCase({ uow, clock, ids, qrSigner: qr, events: eventBus }),
    openShift: new OpenCashShiftUseCase({ uow, clock, ids, events: eventBus }),
    closeShift: new CloseCashShiftUseCase({ uow, clock, ids, events: eventBus }),
    markCashShiftBackup: new MarkCashShiftBackupUseCase({ uow, clock, ids }),
    getShiftReport: new GetCashShiftReportUseCase({ uow }),
    dispatchTrip: new DispatchTripUseCase({ uow, clock, ids, events: eventBus }),
  };
}

let keySeq = 0;
export function newIdempotencyKey(prefix = 'sale'): string {
  keySeq += 1;
  return `${prefix}-key-${String(keySeq).padStart(6, '0')}`;
}

export async function openDefaultShift(harness: TestHarness, openingCashCents = 50000) {
  return harness.openShift.execute({
    tenantId: TENANT_ID,
    terminalId: TERMINAL_ID,
    userId: DISPATCHER_ID,
    openingCashCents,
  });
}

export interface SaleOverrides {
  tripId?: string;
  seatNumbers?: number[];
  originStopId?: string;
  destinationStopId?: string;
  passengerName?: string;
  passengerPhone?: string;
  passengerType?: 'ADULT' | 'CHILD' | 'INAPAM' | 'STUDENT';
  paymentMethod?: 'CASH' | 'CARD_TERMINAL' | 'TRANSFER' | 'MERCADOPAGO' | 'CONEKTA';
  saleChannel?: 'POS_OFFLINE' | 'WEB_PWA' | 'MOBILE_APP';
  cashReceivedCents?: number;
  terminalId?: string;
  operatorUserId?: string;
  tenantId?: string;
  idempotencyKey?: string;
}

export function saleInput(overrides: SaleOverrides = {}) {
  const paymentMethod = overrides.paymentMethod ?? 'CASH';
  const input = {
    tenantId: overrides.tenantId ?? TENANT_ID,
    tripId: overrides.tripId ?? TRIP_FIXED_ID,
    seatNumbers: overrides.seatNumbers ?? [3],
    originStopId: overrides.originStopId ?? STOP_S1,
    destinationStopId: overrides.destinationStopId ?? STOP_S2,
    passengerName: overrides.passengerName ?? 'Maria Guadalupe Hernandez',
    passengerPhone: overrides.passengerPhone,
    passengerType: overrides.passengerType ?? ('ADULT' as const),
    paymentMethod,
    saleChannel: overrides.saleChannel ?? ('POS_OFFLINE' as const),
    cashReceivedCents:
      paymentMethod === 'CASH' ? (overrides.cashReceivedCents ?? 5000) : overrides.cashReceivedCents,
    terminalId: overrides.terminalId ?? TERMINAL_ID,
    operatorUserId: overrides.operatorUserId ?? DISPATCHER_ID,
    idempotencyKey: overrides.idempotencyKey ?? newIdempotencyKey(),
  };
  return input;
}

export function fillSaleInput(overrides: SaleOverrides = {}) {
  const paymentMethod = overrides.paymentMethod ?? 'CASH';
  return {
    tenantId: overrides.tenantId ?? TENANT_ID,
    tripId: overrides.tripId ?? TRIP_FILL_ID,
    seatNumbers: overrides.seatNumbers ?? [1],
    originStopId: overrides.originStopId ?? STOP_F0,
    destinationStopId: overrides.destinationStopId ?? STOP_F1,
    passengerName: overrides.passengerName ?? 'Juan Perez Lopez',
    passengerPhone: overrides.passengerPhone,
    passengerType: overrides.passengerType ?? ('ADULT' as const),
    paymentMethod,
    saleChannel: overrides.saleChannel ?? ('POS_OFFLINE' as const),
    cashReceivedCents:
      paymentMethod === 'CASH' ? (overrides.cashReceivedCents ?? 50000) : overrides.cashReceivedCents,
    terminalId: overrides.terminalId ?? TERMINAL_ID,
    operatorUserId: overrides.operatorUserId ?? DISPATCHER_ID,
    idempotencyKey: overrides.idempotencyKey ?? newIdempotencyKey(),
  };
}

export async function sellTickets(
  harness: TestHarness,
  overrides: SaleOverrides = {},
): Promise<Ticket[]> {
  const result = await harness.sellTicket.execute(saleInput(overrides));
  return result.tickets;
}
