import { assertCurrencyCents, assertIntegerInRange, applyBps } from './money';

export interface DriverLiquidationInput {
  grossIncomeCents: number;
  fuelExpenseCents: number;
  tollExpenseCents: number;
  otherExpensesCents: number;
  driverCommissionRateBps: number;
}

export interface DriverLiquidationResult {
  grossIncomeCents: number;
  fuelExpenseCents: number;
  tollExpenseCents: number;
  otherExpensesCents: number;
  totalExpensesCents: number;
  driverCommissionRateBps: number;
  driverCommissionCents: number;
  netDeliveredCents: number;
}

/**
 * Driver trip settlement:
 * commission = round(gross * bps / 10000)
 * net delivered = gross - commission - fuel - tolls - other expenses.
 */
export function calculateDriverLiquidation(input: DriverLiquidationInput): DriverLiquidationResult {
  assertCurrencyCents(input.grossIncomeCents, 'grossIncomeCents');
  assertCurrencyCents(input.fuelExpenseCents, 'fuelExpenseCents');
  assertCurrencyCents(input.tollExpenseCents, 'tollExpenseCents');
  assertCurrencyCents(input.otherExpensesCents, 'otherExpensesCents');
  assertIntegerInRange(input.driverCommissionRateBps, 0, 10000, 'driverCommissionRateBps');

  const totalExpensesCents = input.fuelExpenseCents + input.tollExpenseCents + input.otherExpensesCents;
  const driverCommissionCents = applyBps(input.grossIncomeCents, input.driverCommissionRateBps);
  const netDeliveredCents = input.grossIncomeCents - driverCommissionCents - totalExpensesCents;

  return {
    ...input,
    totalExpensesCents,
    driverCommissionCents,
    netDeliveredCents,
  };
}
