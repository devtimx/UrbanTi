import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type {
  PassengerType,
  PaymentMethod,
  PaymentStatus,
  RefreshTokenRevokeReason,
  SaleChannel,
  ScheduleMode,
  SeatLayout,
  TicketStatus,
  TripStatus,
  UserRole,
} from '@urbanti/shared-domain';

/**
 * PostgreSQL mirror of the local SQLite schema (`apps/client-app/src/db/schema/sqlite.ts`).
 * Keep both in sync: table/column names match PowerSync's client schema,
 * money is INTEGER centavos, timestamps are UTC ISO-8601 TEXT and IDs are
 * UUIDv7 TEXT so replicated rows need no type conversion beyond booleans.
 */
export const tenants = pgTable('tenants', {
  id: text('id').primaryKey(),
  businessName: text('business_name').notNull(),
  commercialName: text('commercial_name').notNull(),
  rfc: text('rfc').notNull(),
  logoUrl: text('logo_url'),
  primaryColor: text('primary_color').notNull(),
  /** Cloud VPS or DDNS endpoint where terminals sync; editable by the owner. */
  syncEndpointUrl: text('sync_endpoint_url'),
  activePaymentGateways: jsonb('active_payment_gateways').$type<string[]>().notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  deletedAt: text('deleted_at'),
});

export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    fullName: text('full_name').notNull(),
    role: text('role').$type<UserRole>().notNull(),
    pinHash: text('pin_hash').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (table) => [index('users_tenant_idx').on(table.tenantId)],
);

export const routes = pgTable(
  'routes',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    name: text('name').notNull(),
    originName: text('origin_name').notNull(),
    destinationName: text('destination_name').notNull(),
    scheduleMode: text('schedule_mode').$type<ScheduleMode>().notNull(),
    allowsIntermediateStops: boolean('allows_intermediate_stops').notNull().default(false),
    minPassengersToDepart: integer('min_passengers_to_depart').notNull().default(1),
    fixedScheduleCutoffMinutes: integer('fixed_schedule_cutoff_minutes').notNull().default(15),
    driverCommissionBps: integer('driver_commission_bps').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (table) => [index('routes_tenant_idx').on(table.tenantId)],
);

export const branches = pgTable(
  'branches',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    code: text('code').notNull(),
    name: text('name').notNull(),
    routeStopId: text('route_stop_id'),
    address: text('address'),
    isMainHub: boolean('is_main_hub').notNull().default(false),
    lastSeenAt: text('last_seen_at'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (table) => [
    uniqueIndex('branches_tenant_code_uq').on(table.tenantId, table.code),
    index('branches_tenant_idx').on(table.tenantId),
  ],
);

export const routeStops = pgTable(
  'route_stops',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    routeId: text('route_id')
      .notNull()
      .references(() => routes.id),
    branchId: text('branch_id').references(() => branches.id),
    stopName: text('stop_name').notNull(),
    stopOrder: integer('stop_order').notNull(),
    estimatedMinutesFromOrigin: integer('estimated_minutes_from_origin').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (table) => [
    index('route_stops_route_idx').on(table.tenantId, table.routeId),
    uniqueIndex('route_stops_order_uq').on(table.routeId, table.stopOrder),
  ],
);

export const routeFares = pgTable(
  'route_fares',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    routeId: text('route_id')
      .notNull()
      .references(() => routes.id),
    originStopId: text('origin_stop_id')
      .notNull()
      .references(() => routeStops.id),
    destinationStopId: text('destination_stop_id')
      .notNull()
      .references(() => routeStops.id),
    passengerType: text('passenger_type').$type<PassengerType>().notNull(),
    priceCents: integer('price_cents').notNull(),
    taxRateBps: integer('tax_rate_bps').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (table) => [
    index('route_fares_route_idx').on(table.tenantId, table.routeId),
    uniqueIndex('route_fares_matrix_uq').on(
      table.routeId,
      table.originStopId,
      table.destinationStopId,
      table.passengerType,
    ),
  ],
);

export const vehicles = pgTable(
  'vehicles',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    economicNumber: text('economic_number').notNull(),
    plateNumber: text('plate_number').notNull(),
    model: text('model').notNull(),
    seatLayout: jsonb('seat_layout_json').$type<SeatLayout>().notNull(),
    totalSeats: integer('total_seats').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (table) => [index('vehicles_tenant_idx').on(table.tenantId)],
);

export const drivers = pgTable(
  'drivers',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    fullName: text('full_name').notNull(),
    licenseNumber: text('license_number').notNull(),
    phone: text('phone').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (table) => [index('drivers_tenant_idx').on(table.tenantId)],
);

export const trips = pgTable(
  'trips',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    routeId: text('route_id')
      .notNull()
      .references(() => routes.id),
    vehicleId: text('vehicle_id')
      .notNull()
      .references(() => vehicles.id),
    driverId: text('driver_id').references(() => drivers.id),
    departureDate: text('departure_date').notNull(),
    scheduledTime: text('scheduled_time'),
    mode: text('mode').$type<ScheduleMode>().notNull(),
    status: text('status').$type<TripStatus>().notNull(),
    departedAt: text('departed_at'),
    arrivedAt: text('arrived_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (table) => [
    index('trips_tenant_date_idx').on(table.tenantId, table.departureDate),
    index('trips_route_idx').on(table.tenantId, table.routeId),
  ],
);

export const cashShifts = pgTable(
  'cash_shifts',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    branchId: text('branch_id').references(() => branches.id),
    terminalId: text('terminal_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    openedAt: text('opened_at').notNull(),
    closedAt: text('closed_at'),
    openingCashCents: integer('opening_cash_cents').notNull(),
    expectedCashCents: integer('expected_cash_cents'),
    declaredCashCents: integer('declared_cash_cents'),
    backupExported: boolean('backup_exported').notNull().default(false),
    notes: text('notes'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (table) => [index('cash_shifts_terminal_idx').on(table.tenantId, table.terminalId, table.closedAt)],
);

export const tickets = pgTable(
  'tickets',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    tripId: text('trip_id')
      .notNull()
      .references(() => trips.id),
    branchId: text('branch_id').references(() => branches.id),
    saleGroupId: text('sale_group_id').notNull(),
    saleIdempotencyKey: text('sale_idempotency_key').notNull(),
    cashShiftId: text('cash_shift_id').references(() => cashShifts.id),
    folio: text('folio').notNull(),
    seatNumber: integer('seat_number').notNull(),
    originStopId: text('origin_stop_id')
      .notNull()
      .references(() => routeStops.id),
    destinationStopId: text('destination_stop_id')
      .notNull()
      .references(() => routeStops.id),
    passengerName: text('passenger_name').notNull(),
    passengerPhone: text('passenger_phone'),
    passengerType: text('passenger_type').$type<PassengerType>().notNull(),
    priceCents: integer('price_cents').notNull(),
    taxRateBps: integer('tax_rate_bps').notNull(),
    taxCents: integer('tax_cents').notNull(),
    paymentMethod: text('payment_method').$type<PaymentMethod>().notNull(),
    paymentStatus: text('payment_status').$type<PaymentStatus>().notNull(),
    saleChannel: text('sale_channel').$type<SaleChannel>().notNull(),
    status: text('status').$type<TicketStatus>().notNull(),
    conflictFlag: boolean('conflict_flag').notNull().default(false),
    qrToken: text('qr_token').notNull(),
    boardedAt: text('boarded_at'),
    terminalId: text('terminal_id'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (table) => [
    uniqueIndex('tickets_tenant_folio_uq').on(table.tenantId, table.folio),
    uniqueIndex('tickets_sale_seat_uq').on(table.tenantId, table.saleIdempotencyKey, table.seatNumber),
    index('tickets_trip_seat_idx').on(table.tripId, table.seatNumber),
    index('tickets_shift_idx').on(table.tenantId, table.cashShiftId),
  ],
);

export const tripLiquidations = pgTable(
  'trip_liquidations',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    branchId: text('branch_id').references(() => branches.id),
    tripId: text('trip_id')
      .notNull()
      .references(() => trips.id),
    grossIncomeCents: integer('gross_income_cents').notNull(),
    fuelExpenseCents: integer('fuel_expense_cents').notNull(),
    tollExpenseCents: integer('toll_expense_cents').notNull(),
    otherExpensesCents: integer('other_expenses_cents').notNull(),
    driverCommissionCents: integer('driver_commission_cents').notNull(),
    netDeliveredCents: integer('net_delivered_cents').notNull(),
    commissionRateBps: integer('commission_rate_bps').notNull(),
    notes: text('notes'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (table) => [uniqueIndex('trip_liquidations_trip_uq').on(table.tenantId, table.tripId)],
);

/**
 * Local-only counters (folio sequences) intentionally mirror the SQLite table
 * so a future server-side folio authority can reuse the shape. `counters` is
 * NOT synchronized by PowerSync (see powersync/sync-rules.yaml).
 */
export const counters = pgTable(
  'counters',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    key: text('key').notNull(),
    value: integer('value').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.key] })],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    actorUserId: text('actor_user_id'),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    metadataJson: text('metadata_json').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [index('audit_logs_tenant_idx').on(table.tenantId, table.createdAt)],
);

/**
 * Cloud refresh-token families. Never synchronized by PowerSync: only hashes
 * live here, and the client's offline lease is independent from these rows.
 */
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    familyId: text('family_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    role: text('role').$type<UserRole>().notNull(),
    terminalId: text('terminal_id').notNull(),
    issuedAt: text('issued_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    rotatedAt: text('rotated_at'),
    revokedAt: text('revoked_at'),
    revokedReason: text('revoked_reason').$type<RefreshTokenRevokeReason>(),
    replacedByTokenId: text('replaced_by_token_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (table) => [
    uniqueIndex('refresh_tokens_token_hash_uq').on(table.tokenHash),
    index('refresh_tokens_family_idx').on(table.tenantId, table.familyId),
    index('refresh_tokens_user_idx').on(table.tenantId, table.userId),
  ],
);

export const postgresSchema = {
  tenants,
  branches,
  users,
  routes,
  routeStops,
  routeFares,
  vehicles,
  drivers,
  trips,
  tickets,
  cashShifts,
  tripLiquidations,
  counters,
  auditLogs,
  refreshTokens,
};
