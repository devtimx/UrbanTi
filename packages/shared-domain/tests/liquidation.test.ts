import { describe, expect, it } from 'vitest';
import { calculateDriverLiquidation } from '../src';

describe('driver trip liquidation', () => {
  it('computes commission with bps rounding and net delivered', () => {
    const result = calculateDriverLiquidation({
      grossIncomeCents: 12345,
      fuelExpenseCents: 2000,
      tollExpenseCents: 500,
      otherExpensesCents: 345,
      driverCommissionRateBps: 1000,
    });
    // commission: 12345 * 10% = 1234.5 -> 1235
    expect(result.driverCommissionCents).toBe(1235);
    expect(result.totalExpensesCents).toBe(2845);
    expect(result.netDeliveredCents).toBe(12345 - 1235 - 2845);
  });

  it('handles zero commission and zero gross', () => {
    expect(
      calculateDriverLiquidation({
        grossIncomeCents: 0,
        fuelExpenseCents: 0,
        tollExpenseCents: 0,
        otherExpensesCents: 0,
        driverCommissionRateBps: 1500,
      }),
    ).toMatchObject({ driverCommissionCents: 0, netDeliveredCents: 0 });
  });

  it('can yield negative net delivered when expenses exceed income', () => {
    const result = calculateDriverLiquidation({
      grossIncomeCents: 1000,
      fuelExpenseCents: 1500,
      tollExpenseCents: 0,
      otherExpensesCents: 0,
      driverCommissionRateBps: 1000,
    });
    expect(result.driverCommissionCents).toBe(100);
    expect(result.netDeliveredCents).toBe(-600);
  });

  it('rejects invalid inputs', () => {
    expect(() =>
      calculateDriverLiquidation({
        grossIncomeCents: -100,
        fuelExpenseCents: 0,
        tollExpenseCents: 0,
        otherExpensesCents: 0,
        driverCommissionRateBps: 1000,
      }),
    ).toThrow();
    expect(() =>
      calculateDriverLiquidation({
        grossIncomeCents: 1000,
        fuelExpenseCents: 0,
        tollExpenseCents: 0,
        otherExpensesCents: 0,
        driverCommissionRateBps: 10001,
      }),
    ).toThrow();
  });
});
