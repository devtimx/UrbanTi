import type {
  AuditLog,
  Branch,
  CashShift,
  RefreshToken,
  RefreshTokenRevokeReason,
  Route,
  RouteFare,
  RouteStop,
  SeatLayout,
  Tenant,
  Ticket,
  Trip,
  TripLiquidation,
  TripStatus,
  User,
  Vehicle,
  PassengerType,
  SaleChannel,
} from './types';
import type { ShiftOutcome } from './cash-shift';

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

/**
 * Salted password/PIN hashing contract. Implementations live in infrastructure
 * (WebCrypto PBKDF2 in the client) so the domain never depends on crypto APIs.
 */
export interface PinHasher {
  hash(pin: string): Promise<string>;
  verify(pin: string, encodedHash: string): Promise<boolean>;
}

/** Generates cryptographically random opaque refresh tokens; implementations live in infrastructure. */
export interface RefreshTokenGenerator {
  generate(): string;
}

/** Hashes opaque refresh tokens before persistence so raw tokens are never stored. */
export interface RefreshTokenHasher {
  hash(token: string): Promise<string>;
}

export type DomainEvent =
  | {
      type: 'ticket.sold';
      occurredAt: string;
      tenantId: string;
      ticketId: string;
      tripId: string;
      saleGroupId: string;
      saleChannel: SaleChannel;
      passengerType: PassengerType;
      totalCents: number;
      shiftId: string | null;
    }
  | {
      type: 'trip.ready_to_depart';
      occurredAt: string;
      tenantId: string;
      tripId: string;
      occupiedSeats: number;
      minPassengersToDepart: number;
    }
  | {
      type: 'trip.dispatched';
      occurredAt: string;
      tenantId: string;
      tripId: string;
      forced: boolean;
      grossIncomeCents: number;
      netDeliveredCents: number;
    }
  | {
      type: 'cash_shift.opened';
      occurredAt: string;
      tenantId: string;
      shiftId: string;
      terminalId: string;
      openingCashCents: number;
    }
  | {
      type: 'cash_shift.closed';
      occurredAt: string;
      tenantId: string;
      shiftId: string;
      terminalId: string;
      expectedCashCents: number;
      declaredCashCents: number;
      differenceCents: number;
      outcome: ShiftOutcome;
    }
  | {
      type: 'ticket.conflict_resolved';
      occurredAt: string;
      tenantId: string;
      tripId: string;
      physicalTicketId: string;
      affectedTicketId: string;
      resolution: 'REASSIGNED' | 'REQUIRES_REASSIGNMENT';
      previousSeatNumber: number;
      newSeatNumber: number | null;
      creditCents: number;
    };

export interface EventBus {
  publish(event: DomainEvent): Promise<void> | void;
}

export interface TenantRepository {
  findById(id: string): Promise<Tenant | null>;
}

export interface UserRepository {
  findById(tenantId: string, id: string): Promise<User | null>;
  listByTenant(tenantId: string): Promise<User[]>;
}

export interface BranchRepository {
  findById(tenantId: string, id: string): Promise<Branch | null>;
  findByCode(tenantId: string, code: string): Promise<Branch | null>;
  findByRouteStop(tenantId: string, routeStopId: string): Promise<Branch | null>;
  listByTenant(tenantId: string): Promise<Branch[]>;
  markLastSeen(tenantId: string, id: string, lastSeenAt: string): Promise<void>;
}

export interface RouteRepository {
  findById(tenantId: string, id: string): Promise<Route | null>;
  listByTenant(tenantId: string): Promise<Route[]>;
  findStopsByRoute(tenantId: string, routeId: string): Promise<RouteStop[]>;
  findFaresByRoute(tenantId: string, routeId: string): Promise<RouteFare[]>;
}

export interface VehicleRepository {
  findById(tenantId: string, id: string): Promise<Vehicle | null>;
  listByTenant(tenantId: string): Promise<Vehicle[]>;
}

export interface TripStatusPatch {
  departedAt?: string | null;
  arrivedAt?: string | null;
  updatedAt: string;
}

export interface TripRepository {
  findById(tenantId: string, id: string): Promise<Trip | null>;
  listByTenant(tenantId: string): Promise<Trip[]>;
  listByDate(tenantId: string, departureDate: string): Promise<Trip[]>;
  updateStatus(tenantId: string, tripId: string, status: TripStatus, patch: TripStatusPatch): Promise<void>;
}

export type TicketPatch = Partial<
  Pick<
    Ticket,
    | 'boardedAt'
    | 'status'
    | 'paymentStatus'
    | 'seatNumber'
    | 'cashShiftId'
    | 'branchId'
    | 'conflictFlag'
    | 'qrToken'
    | 'updatedAt'
    | 'deletedAt'
  >
>;

export interface TicketSyncCursor {
  updatedAt: string;
  id: string;
}

export interface TicketRepository {
  findById(tenantId: string, id: string): Promise<Ticket | null>;
  /** Includes soft-deleted tickets so sync mutations can replay idempotently. */
  findByIdIncludingDeleted(tenantId: string, id: string): Promise<Ticket | null>;
  listByTrip(tenantId: string, tripId: string): Promise<Ticket[]>;
  findBySaleIdempotencyKey(tenantId: string, key: string): Promise<Ticket[]>;
  findByShiftId(tenantId: string, shiftId: string): Promise<Ticket[]>;
  listByTenant(tenantId: string, limit?: number): Promise<Ticket[]>;
  /** Keyset pagination over (updated_at, id), including tombstones (`deleted_at`). */
  listUpdatedSince(tenantId: string, cursor: TicketSyncCursor | null, limit: number): Promise<Ticket[]>;
  insert(ticket: Ticket): Promise<void>;
  update(tenantId: string, id: string, patch: TicketPatch): Promise<void>;
}

export interface CashShiftClosePatch {
  closedAt: string;
  expectedCashCents: number;
  declaredCashCents: number;
  notes: string | null;
  backupExported?: boolean;
  updatedAt: string;
}

export interface CashShiftRepository {
  findById(tenantId: string, id: string): Promise<CashShift | null>;
  findOpenByTerminal(tenantId: string, terminalId: string): Promise<CashShift | null>;
  listByTenant(tenantId: string): Promise<CashShift[]>;
  insert(shift: CashShift): Promise<void>;
  close(tenantId: string, id: string, patch: CashShiftClosePatch): Promise<void>;
  markBackupExported(tenantId: string, id: string, backupExported: boolean, updatedAt: string): Promise<void>;
}

export interface TripLiquidationRepository {
  findByTripId(tenantId: string, tripId: string): Promise<TripLiquidation | null>;
  listByTenant(tenantId: string): Promise<TripLiquidation[]>;
  insert(liquidation: TripLiquidation): Promise<void>;
}

export interface CounterRepository {
  /** Atomically increments and returns the next value for a tenant-scoped key. */
  nextValue(tenantId: string, key: string): Promise<number>;
}

export interface AuditLogRepository {
  append(entry: AuditLog): Promise<void>;
  listByTenant(tenantId: string, limit?: number): Promise<AuditLog[]>;
}

export interface RefreshTokenRotationPatch {
  rotatedAt: string;
  revokedAt: string;
  revokedReason: RefreshTokenRevokeReason;
  replacedByTokenId: string;
  updatedAt: string;
}

export interface RefreshTokenRepository {
  /** Finds by globally unique hash; inside a unit of work this locks the row with `FOR UPDATE`. */
  findByTokenHash(tokenHash: string): Promise<RefreshToken | null>;
  insert(token: RefreshToken): Promise<void>;
  markRotated(tenantId: string, id: string, patch: RefreshTokenRotationPatch): Promise<void>;
  /** Revokes every still-active token in the family; already revoked rows keep their original reason. */
  revokeFamily(
    tenantId: string,
    familyId: string,
    revokedAt: string,
    reason: RefreshTokenRevokeReason,
    updatedAt: string,
  ): Promise<void>;
}

export interface Repositories {
  tenants: TenantRepository;
  branches: BranchRepository;
  users: UserRepository;
  routes: RouteRepository;
  vehicles: VehicleRepository;
  trips: TripRepository;
  tickets: TicketRepository;
  cashShifts: CashShiftRepository;
  liquidations: TripLiquidationRepository;
  counters: CounterRepository;
  auditLogs: AuditLogRepository;
  refreshTokens: RefreshTokenRepository;
}

/**
 * Unit of Work: `transaction` must be atomic and serializable enough to avoid
 * double-selling the same seat from concurrent terminal operations.
 */
export interface UnitOfWork {
  transaction<T>(work: (repos: Repositories) => Promise<T>): Promise<T>;
  read<T>(work: (repos: Repositories) => Promise<T>): Promise<T>;
}

export interface CreateVehicleInput {
  id: string;
  tenantId: string;
  economicNumber: string;
  plateNumber: string;
  model: string;
  seatLayout: SeatLayout;
  totalSeats: number;
  createdAt: string;
}
