import { z } from 'zod';
import { DomainError } from './errors';
import {
  PASSENGER_TYPES,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
  SALE_CHANNELS,
  TICKET_STATUSES,
  USER_ROLES,
} from './types';

const idSchema = z.string().trim().min(1).max(128);
const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');
const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:mm');

/** Terminal IDs are used as folio prefixes, so only uppercase safe characters are allowed. */
export const TERMINAL_ID_PATTERN = /^[A-Z0-9][A-Z0-9-]{1,11}$/;
export const terminalIdSchema = z
  .string()
  .trim()
  .regex(TERMINAL_ID_PATTERN, 'Expected terminal id like CAJA-01');
export const PIN_PATTERN = /^\d{4,8}$/;

export const pinLoginInputSchema = z.object({
  tenantId: idSchema,
  userId: idSchema,
  pin: z.string().regex(PIN_PATTERN, 'PIN must be 4 to 8 digits'),
  terminalId: terminalIdSchema,
});
export type PinLoginInput = z.infer<typeof pinLoginInputSchema>;

/**
 * Refresh tokens are opaque base64url strings generated with at least 256 bits
 * of entropy. Strict format validation rejects malformed payloads before any
 * database lookup; well-formed but unknown tokens fail with REFRESH_TOKEN_INVALID.
 */
export const refreshTokenValueSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{32,256}$/, 'Invalid refresh token format');

export const refreshTokenInputSchema = z.object({ refreshToken: refreshTokenValueSchema }).strict();
export type RefreshTokenInput = z.infer<typeof refreshTokenInputSchema>;

export const issueRefreshTokenInputSchema = z
  .object({
    tenantId: idSchema,
    userId: idSchema,
    terminalId: terminalIdSchema,
  })
  .strict();
export type IssueRefreshTokenInput = z.infer<typeof issueRefreshTokenInputSchema>;

export const refreshTokenRoleSchema = z.enum(USER_ROLES);

const isoDateTimeSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => Number.isFinite(Date.parse(value)), 'Expected an ISO-8601 timestamp');

export const syncedPosTicketSchema = z
  .object({
    id: idSchema,
    tenantId: idSchema,
    tripId: idSchema,
    branchId: idSchema.nullable().default(null),
    saleGroupId: idSchema,
    saleIdempotencyKey: z.string().trim().min(8).max(128),
    cashShiftId: idSchema.nullable(),
    folio: z.string().trim().min(1).max(64),
    seatNumber: z.number().int().min(1).max(200),
    originStopId: idSchema,
    destinationStopId: idSchema,
    passengerName: z.string().trim().min(5, 'Full passenger name is required for traveler insurance').max(160),
    passengerPhone: z
      .string()
      .trim()
      .regex(/^[0-9+\-\s()]{7,20}$/, 'Invalid phone number')
      .nullable(),
    passengerType: z.enum(PASSENGER_TYPES),
    priceCents: z.number().int().min(0).max(100_000_000),
    taxRateBps: z.number().int().min(0).max(10000),
    taxCents: z.number().int().min(0).max(100_000_000),
    paymentMethod: z.enum(PAYMENT_METHODS),
    paymentStatus: z.enum(PAYMENT_STATUSES),
    saleChannel: z.literal('POS_OFFLINE'),
    status: z.enum(TICKET_STATUSES),
    conflictFlag: z.boolean().default(false),
    qrToken: z.string().trim().min(1).max(4096),
    boardedAt: isoDateTimeSchema.nullable(),
    terminalId: terminalIdSchema.nullable(),
    createdByUserId: idSchema.nullable(),
    createdAt: isoDateTimeSchema,
    updatedAt: isoDateTimeSchema,
    deletedAt: isoDateTimeSchema.nullable(),
  })
  .superRefine((value, ctx) => {
    if (value.taxCents > value.priceCents) {
      ctx.addIssue({ code: 'custom', path: ['taxCents'], message: 'taxCents cannot exceed priceCents' });
    }
    if (value.paymentMethod === 'MERCADOPAGO' || value.paymentMethod === 'CONEKTA') {
      ctx.addIssue({
        code: 'custom',
        path: ['paymentMethod'],
        message: 'Online payment gateways cannot be used as POS payment method',
      });
    }
  });
export type SyncedPosTicket = z.infer<typeof syncedPosTicketSchema>;

export const reconcileSyncedPosTicketInputSchema = z
  .object({
    tenantId: idSchema,
    actorUserId: idSchema,
    terminalId: terminalIdSchema,
    ticket: syncedPosTicketSchema,
  })
  .superRefine((value, ctx) => {
    if (value.ticket.tenantId !== value.tenantId) {
      ctx.addIssue({
        code: 'custom',
        path: ['ticket', 'tenantId'],
        message: 'Ticket tenantId must match the upload tenant',
      });
    }
    if (value.ticket.terminalId !== value.terminalId) {
      ctx.addIssue({
        code: 'custom',
        path: ['ticket', 'terminalId'],
        message: 'Ticket terminalId must match the uploading terminal',
      });
    }
  });
export type ReconcileSyncedPosTicketInput = z.infer<typeof reconcileSyncedPosTicketInputSchema>;

/**
 * PowerSync/terminal upload batch. Tenant, actor and terminal are NOT taken
 * from this payload: the API derives them from the signed bearer token.
 */
export const syncUploadBatchSchema = z
  .object({
    tickets: z.array(syncedPosTicketSchema).min(1).max(25),
  })
  .strict();
export type SyncUploadBatch = z.infer<typeof syncUploadBatchSchema>;

export const ticketSyncCursorSchema = z
  .object({
    updatedAt: isoDateTimeSchema,
    id: idSchema,
  })
  .strict();
export type TicketSyncCursorInput = z.infer<typeof ticketSyncCursorSchema>;

/**
 * Batch PATCH/DELETE mutations for tickets already owned by the same terminal.
 * `baseUpdatedAt` is the server `updated_at` the terminal last observed, used
 * for optimistic concurrency; retries that already reached the target state
 * are idempotent replays.
 */
export const patchSyncedTicketMutationSchema = z
  .object({
    ticketId: idSchema,
    baseUpdatedAt: isoDateTimeSchema,
    boardedAt: isoDateTimeSchema,
  })
  .strict();
export type PatchSyncedTicketMutation = z.infer<typeof patchSyncedTicketMutationSchema>;

export const patchSyncedTicketBatchSchema = z
  .object({
    mutations: z.array(patchSyncedTicketMutationSchema).min(1).max(25),
  })
  .strict();
export type PatchSyncedTicketBatch = z.infer<typeof patchSyncedTicketBatchSchema>;

export const deleteSyncedTicketMutationSchema = z
  .object({
    ticketId: idSchema,
    baseUpdatedAt: isoDateTimeSchema,
  })
  .strict();
export type DeleteSyncedTicketMutation = z.infer<typeof deleteSyncedTicketMutationSchema>;

export const deleteSyncedTicketBatchSchema = z
  .object({
    mutations: z.array(deleteSyncedTicketMutationSchema).min(1).max(25),
  })
  .strict();
export type DeleteSyncedTicketBatch = z.infer<typeof deleteSyncedTicketBatchSchema>;

export const patchSyncedTicketInputSchema = z
  .object({
    tenantId: idSchema,
    actorUserId: idSchema,
    terminalId: terminalIdSchema,
    mutation: patchSyncedTicketMutationSchema,
  })
  .strict();
export type PatchSyncedTicketInput = z.infer<typeof patchSyncedTicketInputSchema>;

export const deleteSyncedTicketInputSchema = z
  .object({
    tenantId: idSchema,
    actorUserId: idSchema,
    terminalId: terminalIdSchema,
    mutation: deleteSyncedTicketMutationSchema,
  })
  .strict();
export type DeleteSyncedTicketInput = z.infer<typeof deleteSyncedTicketInputSchema>;

export const syncChangesQuerySchema = z
  .object({
    since: isoDateTimeSchema.optional(),
    sinceId: idSchema.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.since === undefined) !== (value.sinceId === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: [value.since === undefined ? 'since' : 'sinceId'],
        message: 'since and sinceId must be provided together',
      });
    }
  });
export type SyncChangesQuery = z.infer<typeof syncChangesQuerySchema>;

export const listTicketChangesInputSchema = z
  .object({
    tenantId: idSchema,
    actorUserId: idSchema,
    since: ticketSyncCursorSchema.nullable(),
    limit: z.number().int().min(1).max(200),
  })
  .strict();
export type ListTicketChangesInput = z.infer<typeof listTicketChangesInputSchema>;

export const sellTicketInputSchema = z
  .object({
    tenantId: idSchema,
    tripId: idSchema,
    seatNumbers: z.array(z.number().int().min(1).max(200)).min(1).max(8),
    originStopId: idSchema,
    destinationStopId: idSchema,
    passengerName: z.string().trim().min(5, 'Full passenger name is required for traveler insurance').max(160),
    passengerPhone: z
      .string()
      .trim()
      .regex(/^[0-9+\-\s()]{7,20}$/, 'Invalid phone number')
      .nullable()
      .optional(),
    passengerType: z.enum(PASSENGER_TYPES),
    paymentMethod: z.enum(PAYMENT_METHODS),
    saleChannel: z.enum(SALE_CHANNELS),
    cashReceivedCents: z.number().int().min(0).max(100_000_000).optional(),
    terminalId: terminalIdSchema.optional(),
    operatorUserId: idSchema.optional(),
    idempotencyKey: z.string().trim().min(8).max(128),
  })
  .superRefine((value, ctx) => {
    const uniqueSeats = new Set(value.seatNumbers);
    if (uniqueSeats.size !== value.seatNumbers.length) {
      ctx.addIssue({ code: 'custom', path: ['seatNumbers'], message: 'Seat numbers must be unique within a sale' });
    }
    if (value.originStopId === value.destinationStopId) {
      ctx.addIssue({ code: 'custom', path: ['destinationStopId'], message: 'Origin and destination must differ' });
    }
    if (value.saleChannel === 'POS_OFFLINE') {
      if (!value.terminalId) {
        ctx.addIssue({ code: 'custom', path: ['terminalId'], message: 'terminalId is required for POS_OFFLINE sales' });
      }
      if (!value.operatorUserId) {
        ctx.addIssue({ code: 'custom', path: ['operatorUserId'], message: 'operatorUserId is required for POS_OFFLINE sales' });
      }
      if (value.paymentMethod === 'MERCADOPAGO' || value.paymentMethod === 'CONEKTA') {
        ctx.addIssue({ code: 'custom', path: ['paymentMethod'], message: 'Online payment gateways cannot be used as POS payment method' });
      }
    } else if (value.paymentMethod !== 'MERCADOPAGO' && value.paymentMethod !== 'CONEKTA') {
      ctx.addIssue({ code: 'custom', path: ['paymentMethod'], message: 'Online sales require an online payment gateway' });
    }
    if (value.paymentMethod === 'CASH' && value.cashReceivedCents === undefined) {
      ctx.addIssue({ code: 'custom', path: ['cashReceivedCents'], message: 'cashReceivedCents is required for cash payments' });
    }
  });

export type SellTicketInput = z.infer<typeof sellTicketInputSchema>;

export const openCashShiftInputSchema = z.object({
  tenantId: idSchema,
  terminalId: terminalIdSchema,
  userId: idSchema,
  /** Optional explicit branch; otherwise resolved from the branch code matching terminalId. */
  branchId: idSchema.optional(),
  openingCashCents: z.number().int().min(0).max(100_000_000),
});
export type OpenCashShiftInput = z.infer<typeof openCashShiftInputSchema>;

export const closeCashShiftInputSchema = z.object({
  tenantId: idSchema,
  shiftId: idSchema,
  userId: idSchema,
  declaredCashCents: z.number().int().min(0).max(100_000_000),
  notes: z.string().trim().max(500).nullable().optional(),
  /** Marks the Z-close backup as exported in the same close operation. */
  backupExported: z.boolean().optional(),
});
export type CloseCashShiftInput = z.infer<typeof closeCashShiftInputSchema>;

export const markCashShiftBackupInputSchema = z.object({
  tenantId: idSchema,
  shiftId: idSchema,
  userId: idSchema,
  backupExported: z.boolean(),
});
export type MarkCashShiftBackupInput = z.infer<typeof markCashShiftBackupInputSchema>;

export const getCashShiftReportInputSchema = z.object({
  tenantId: idSchema,
  shiftId: idSchema,
});
export type GetCashShiftReportInput = z.infer<typeof getCashShiftReportInputSchema>;

export const dispatchTripInputSchema = z.object({
  tenantId: idSchema,
  tripId: idSchema,
  userId: idSchema,
  force: z.boolean(),
  fuelExpenseCents: z.number().int().min(0).max(100_000_000).optional(),
  tollExpenseCents: z.number().int().min(0).max(100_000_000).optional(),
  otherExpenseCents: z.number().int().min(0).max(100_000_000).optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});
export type DispatchTripInput = z.infer<typeof dispatchTripInputSchema>;

export const listTripsByDateInputSchema = z.object({
  tenantId: idSchema,
  departureDate: isoDateSchema,
});
export type ListTripsByDateInput = z.infer<typeof listTripsByDateInputSchema>;

export const createRouteInputSchema = z.object({
  tenantId: idSchema,
  name: z.string().trim().min(2).max(160),
  originName: z.string().trim().min(2).max(120),
  destinationName: z.string().trim().min(2).max(120),
  scheduleMode: z.enum(['FIXED_SCHEDULE', 'FILL_CAPACITY']),
  allowsIntermediateStops: z.boolean(),
  minPassengersToDepart: z.number().int().min(1).max(200),
  fixedScheduleCutoffMinutes: z.number().int().min(0).max(1440),
  driverCommissionBps: z.number().int().min(0).max(10000),
  isActive: z.boolean(),
});
export type CreateRouteInput = z.infer<typeof createRouteInputSchema>;

export const scheduledTimeSchema = timeSchema;

/** Converts Zod issues into the stable VALIDATION_ERROR domain contract. */
export function parseWithSchema<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid input', {
      issues: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  return result.data;
}
