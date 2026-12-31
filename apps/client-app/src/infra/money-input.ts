import { DomainError } from '@urbanti/shared-domain';

/**
 * Parses a user-entered MXN amount ("45", "45.5", "45.50") into integer
 * centavos without floating-point arithmetic. Returns null for empty input.
 */
export function parseMxnToCents(input: string): number | null {
  const trimmed = input.trim().replace(/[$,\s]/g, '');
  if (trimmed.length === 0) return null;
  const match = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(trimmed);
  if (!match) return null;
  const pesos = Number(match[1]);
  const cents = Number((match[2] ?? '').padEnd(2, '0'));
  const total = pesos * 100 + cents;
  if (!Number.isSafeInteger(total)) return null;
  return total;
}

export function parseMxnToCentsStrict(input: string, fieldLabel: string): number {
  const parsed = parseMxnToCents(input);
  if (parsed === null) {
    throw new DomainError('VALIDATION_ERROR', `${fieldLabel} no es un monto válido (usa hasta 2 decimales)`);
  }
  return parsed;
}
