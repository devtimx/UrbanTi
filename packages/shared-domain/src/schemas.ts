import { z } from 'zod';
import { DomainError } from './errors';
import { PASSENGER_TYPES, PAYMENT_METHODS, SALE_CHANNELS } from './types';

const idSchema = z.string().trim().min(1).max(128);
const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');
const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:mm');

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
    terminalId: idSchema.optional(),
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
  terminalId: idSchema,
  userId: idSchema,
  openingCashCents: z.number().int().min(0).max(100_000_000),
});
export type OpenCashShiftInput = z.infer<typeof openCashShiftInputSchema>;

export const closeCashShiftInputSchema = z.object({
  tenantId: idSchema,
  shiftId: idSchema,
  userId: idSchema,
  declaredCashCents: z.number().int().min(0).max(100_000_000),
  notes: z.string().trim().max(500).nullable().optional(),
});
export type CloseCashShiftInput = z.infer<typeof closeCashShiftInputSchema>;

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
