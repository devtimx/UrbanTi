import { DomainError } from './errors';

/**
 * All monetary math is done on integer centavos (MXN). Floating point is
 * never used for money; intermediate products use BigInt to avoid overflow
 * and banker's rounding surprises.
 */
export function assertCurrencyCents(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new DomainError(
      'VALIDATION_ERROR',
      `${field} must be a non-negative integer amount in centavos`,
      { field, value },
    );
  }
}

export function assertIntegerInRange(value: number, min: number, max: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be an integer between ${min} and ${max}`, {
      field,
      value,
    });
  }
}

/** Round-half-up integer division for non-negative integers. */
export function divideRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new DomainError('VALIDATION_ERROR', 'Denominator must be positive');
  }
  if (numerator < 0n) {
    // Symmetric rounding for signed values keeps refund/liquidation math consistent.
    return -divideRoundHalfUp(-numerator, denominator);
  }
  return (numerator * 2n + denominator) / (denominator * 2n);
}

/**
 * Extracts the IVA included in a gross (tax-inclusive) price given a rate in
 * basis points. 1600 bps => tax = round(gross * 1600 / 11600).
 */
export function calculateIncludedTaxCents(grossCents: number, taxRateBps: number): number {
  assertCurrencyCents(grossCents, 'grossCents');
  assertIntegerInRange(taxRateBps, 0, 10000, 'taxRateBps');
  if (taxRateBps === 0 || grossCents === 0) return 0;
  const numerator = BigInt(grossCents) * BigInt(taxRateBps);
  const denominator = 10000n + BigInt(taxRateBps);
  return Number(divideRoundHalfUp(numerator, denominator));
}

export interface FareBreakdown {
  totalCents: number;
  subtotalCents: number;
  taxCents: number;
  taxRateBps: number;
}

export function calculateFareBreakdown(totalCents: number, taxRateBps: number): FareBreakdown {
  const taxCents = calculateIncludedTaxCents(totalCents, taxRateBps);
  return {
    totalCents,
    subtotalCents: totalCents - taxCents,
    taxCents,
    taxRateBps,
  };
}

/** Applies a basis-point rate to an amount (e.g., driver commission). */
export function applyBps(amountCents: number, rateBps: number): number {
  assertCurrencyCents(amountCents, 'amountCents');
  assertIntegerInRange(rateBps, 0, 10000, 'rateBps');
  if (amountCents === 0 || rateBps === 0) return 0;
  return Number(divideRoundHalfUp(BigInt(amountCents) * BigInt(rateBps), 10000n));
}

/** Formats centavos as a Mexican peso amount, e.g. 4550 -> "$45.50". */
export function formatCentsMxn(cents: number): string {
  if (!Number.isSafeInteger(cents)) {
    throw new DomainError('VALIDATION_ERROR', 'Amount must be an integer in centavos');
  }
  const negative = cents < 0;
  const absolute = Math.abs(cents);
  const pesos = Math.floor(absolute / 100);
  const remainder = String(absolute % 100).padStart(2, '0');
  const withThousands = String(pesos).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}$${withThousands}.${remainder}`;
}
