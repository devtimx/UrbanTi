/**
 * Core domain types for UrbanTi. These types are transport-agnostic and are
 * shared between the local SQLite app, the Express API and future services.
 */

export const SCHEDULE_MODES = ['FIXED_SCHEDULE', 'FILL_CAPACITY'] as const;
export type ScheduleMode = (typeof SCHEDULE_MODES)[number];

export const PASSENGER_TYPES = ['ADULT', 'CHILD', 'INAPAM', 'STUDENT'] as const;
export type PassengerType = (typeof PASSENGER_TYPES)[number];

export const TRIP_STATUSES = [
  'SCHEDULED',
  'FORMING',
  'BOARDING',
  'IN_TRANSIT',
  'COMPLETED',
  'CANCELLED',
] as const;
export type TripStatus = (typeof TRIP_STATUSES)[number];

export const PAYMENT_METHODS = [
  'CASH',
  'CARD_TERMINAL',
  'MERCADOPAGO',
  'CONEKTA',
  'TRANSFER',
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const PAYMENT_STATUSES = ['PAID', 'PENDING', 'REFUNDED'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const SALE_CHANNELS = ['POS_OFFLINE', 'WEB_PWA', 'MOBILE_APP'] as const;
export type SaleChannel = (typeof SALE_CHANNELS)[number];

export const TICKET_STATUSES = [
  'ACTIVE',
  'BOARDED',
  'CANCELLED',
  'REQUIRES_REASSIGNMENT',
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const USER_ROLES = ['OWNER', 'DISPATCHER', 'DRIVER', 'PASSENGER'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export interface BaseEntity {
  id: string;
  tenantId: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface Tenant {
  id: string;
  businessName: string;
  commercialName: string;
  rfc: string;
  logoUrl: string | null;
  primaryColor: string;
  /** Cloud VPS or DDNS URL terminals use to reach the sync backend. */
  syncEndpointUrl: string | null;
  activePaymentGateways: string[];
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

/**
 * Physical or intermediate branch/terminal. `routeStopId` links the branch to
 * the stop where its ticket booth operates so sales resolve origin and issuer.
 */
export interface Branch extends BaseEntity {
  code: string;
  name: string;
  routeStopId: string | null;
  address: string | null;
  isMainHub: boolean;
  lastSeenAt: string | null;
  isActive: boolean;
}

export interface User extends BaseEntity {
  fullName: string;
  role: UserRole;
  pinHash: string;
  isActive: boolean;
}

/** User projection safe to return to UI/session state; never includes pinHash. */
export type AuthenticatedUser = Pick<User, 'id' | 'tenantId' | 'fullName' | 'role' | 'isActive'>;

/** Offline authorization lease granted after a successful PIN login. */
export interface AuthLease {
  tenantId: string;
  userId: string;
  role: UserRole;
  terminalId: string;
  issuedAt: string;
  expiresAt: string;
}

export interface PinLoginResult {
  lease: AuthLease;
  user: AuthenticatedUser;
}

export interface Route extends BaseEntity {
  name: string;
  originName: string;
  destinationName: string;
  scheduleMode: ScheduleMode;
  allowsIntermediateStops: boolean;
  /** Threshold for FILL_CAPACITY trips to become BOARDING (cupo lleno). */
  minPassengersToDepart: number;
  /** Online/terminal presale closes N minutes before departure for FIXED_SCHEDULE. */
  fixedScheduleCutoffMinutes: number;
  /** Driver commission in basis points of gross trip income. */
  driverCommissionBps: number;
  isActive: boolean;
}

export interface RouteStop extends BaseEntity {
  routeId: string;
  /** Null for passing stops without a ticket booth (no branch). */
  branchId: string | null;
  stopName: string;
  stopOrder: number;
  estimatedMinutesFromOrigin: number;
}

export interface RouteFare extends BaseEntity {
  routeId: string;
  originStopId: string;
  destinationStopId: string;
  passengerType: PassengerType;
  priceCents: number;
  /** Mexican IVA rate in basis points: 1600 = 16%, 0 = exempt. */
  taxRateBps: number;
}

export type SeatCellKind = 'PASSENGER' | 'DRIVER' | 'EMPTY';

export interface SeatLayoutCell {
  /** Seat numbers are only assigned to PASSENGER cells. */
  seatNumber: number | null;
  row: number;
  column: number;
  kind: SeatCellKind;
}

/**
 * Visual matrix of a van (Nissan Urvan / Sprinter). Rows are indexed from
 * 0 (front) to rows - 1 (back); columns from 0 (left) to columns - 1.
 */
export interface SeatLayout {
  rows: number;
  columns: number;
  /** Number of columns to the left of the aisle. 0 means no aisle. */
  aisleAfterColumn: number;
  seats: SeatLayoutCell[];
}

export interface Vehicle extends BaseEntity {
  economicNumber: string;
  plateNumber: string;
  model: string;
  seatLayout: SeatLayout;
  totalSeats: number;
}

export interface Driver extends BaseEntity {
  fullName: string;
  licenseNumber: string;
  phone: string;
  isActive: boolean;
}

export interface Trip extends BaseEntity {
  routeId: string;
  vehicleId: string;
  driverId: string | null;
  /** Local calendar date in YYYY-MM-DD. */
  departureDate: string;
  /** Local wall-clock time in HH:mm, null for FILL_CAPACITY trips. */
  scheduledTime: string | null;
  mode: ScheduleMode;
  status: TripStatus;
  departedAt: string | null;
  arrivedAt: string | null;
}

export interface Ticket extends BaseEntity {
  tripId: string;
  /** Issuing branch/terminal; null for online sales or legacy pre-v1.1 rows. */
  branchId: string | null;
  saleGroupId: string;
  saleIdempotencyKey: string;
  cashShiftId: string | null;
  folio: string;
  seatNumber: number;
  originStopId: string;
  destinationStopId: string;
  passengerName: string;
  passengerPhone: string | null;
  passengerType: PassengerType;
  /** Total charged price (IVA included) in centavos. */
  priceCents: number;
  taxRateBps: number;
  taxCents: number;
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  saleChannel: SaleChannel;
  status: TicketStatus;
  /** Set when this ticket was involved in a double-booking conflict during sync. */
  conflictFlag: boolean;
  qrToken: string;
  boardedAt: string | null;
  terminalId: string | null;
  createdByUserId: string | null;
}

export interface CashShift extends BaseEntity {
  /** Branch that owns the terminal; null for legacy rows created before branches. */
  branchId: string | null;
  terminalId: string;
  userId: string;
  openedAt: string;
  closedAt: string | null;
  openingCashCents: number;
  expectedCashCents: number | null;
  declaredCashCents: number | null;
  /** True when the Z-close backup was exported to local/USB storage. */
  backupExported: boolean;
  notes: string | null;
}

export interface TripLiquidation extends BaseEntity {
  /** Branch where the driver settles the trip (origin branch by default). */
  branchId: string | null;
  tripId: string;
  grossIncomeCents: number;
  fuelExpenseCents: number;
  tollExpenseCents: number;
  otherExpensesCents: number;
  driverCommissionCents: number;
  netDeliveredCents: number;
  commissionRateBps: number;
  notes: string | null;
}

export interface AuditLog {
  id: string;
  tenantId: string;
  actorUserId: string | null;
  action: string;
  entityType: string;
  entityId: string;
  metadataJson: string;
  createdAt: string;
}

export const REFRESH_TOKEN_REVOKE_REASONS = [
  'ROTATED',
  'REUSE_DETECTED',
  'USER_DENIED',
  'TOKEN_EXPIRED',
  'LOGOUT',
] as const;
export type RefreshTokenRevokeReason = (typeof REFRESH_TOKEN_REVOKE_REASONS)[number];

/**
 * Cloud refresh-token record. Only the SHA-256 hash of the opaque token is
 * persisted; the raw token is returned once to the client and never stored.
 */
export interface RefreshToken {
  id: string;
  tenantId: string;
  userId: string;
  familyId: string;
  tokenHash: string;
  role: UserRole;
  terminalId: string;
  issuedAt: string;
  expiresAt: string;
  rotatedAt: string | null;
  revokedAt: string | null;
  revokedReason: RefreshTokenRevokeReason | null;
  replacedByTokenId: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export type TicketSalePaymentInput =
  | { paymentMethod: 'CASH'; cashReceivedCents: number }
  | {
      paymentMethod: Exclude<PaymentMethod, 'CASH'>;
      cashReceivedCents?: number;
    };
