import { describe, expect, it } from 'vitest';
import {
  applyBps,
  calculateFareBreakdown,
  calculateIncludedTaxCents,
  divideRoundHalfUp,
  formatCentsMxn,
} from '../src';

describe('money and Mexican IVA (integer centavos)', () => {
  it('extracts included 16% IVA with half-up rounding', () => {
    // 4550 * 1600 / 11600 = 627.586... => 628
    expect(calculateIncludedTaxCents(4550, 1600)).toBe(628);
    expect(calculateFareBreakdown(4550, 1600)).toEqual({
      totalCents: 4550,
      subtotalCents: 3922,
      taxCents: 628,
      taxRateBps: 1600,
    });
  });

  it('returns zero tax for exempt fares (0 bps)', () => {
    expect(calculateFareBreakdown(5000, 0)).toEqual({
      totalCents: 5000,
      subtotalCents: 5000,
      taxCents: 0,
      taxRateBps: 0,
    });
  });

  it('rounds exact halves up consistently', () => {
    // 2000 * 1600 / 11600 = 275.862 => 276
    expect(calculateIncludedTaxCents(2000, 1600)).toBe(276);
    // 29 * 1600 / 11600 = 4.0 exactly
    expect(calculateIncludedTaxCents(29, 1600)).toBe(4);
    expect(divideRoundHalfUp(5n, 2n)).toBe(3n);
    expect(divideRoundHalfUp(1n, 2n)).toBe(1n);
    expect(divideRoundHalfUp(0n, 7n)).toBe(0n);
    expect(divideRoundHalfUp(-5n, 2n)).toBe(-3n);
  });

  it('applies basis points for commissions without floating point drift', () => {
    expect(applyBps(6000, 1000)).toBe(600);
    expect(applyBps(12345, 1000)).toBe(1235); // 1234.5 rounds half up
    expect(applyBps(0, 1000)).toBe(0);
    expect(applyBps(999, 0)).toBe(0);
  });

  it('formats centavos as MXN currency', () => {
    expect(formatCentsMxn(4550)).toBe('$45.50');
    expect(formatCentsMxn(123456789)).toBe('$1,234,567.89');
    expect(formatCentsMxn(0)).toBe('$0.00');
    expect(formatCentsMxn(-250)).toBe('-$2.50');
  });

  it('rejects non-integer or negative monetary values', () => {
    expect(() => calculateIncludedTaxCents(45.5, 1600)).toThrowError(/integer/);
    expect(() => calculateIncludedTaxCents(-100, 1600)).toThrowError(/non-negative/);
    expect(() => calculateIncludedTaxCents(1000, 10001)).toThrowError(/between/);
    expect(() => formatCentsMxn(Number.NaN)).toThrow();
  });
});
