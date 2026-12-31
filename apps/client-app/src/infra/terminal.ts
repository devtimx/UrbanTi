import { TERMINAL_ID_PATTERN } from '@urbanti/shared-domain';

export const TERMINAL_STORAGE_KEY = 'urbanti.terminal.v1';
export const FALLBACK_TERMINAL_ID = 'CAJA-01';

export interface TerminalStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): TerminalStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function isValidTerminalId(value: string | null | undefined): value is string {
  return typeof value === 'string' && TERMINAL_ID_PATTERN.test(value);
}

function generateTerminalId(): string {
  const bytes = new Uint8Array(3);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  }
  const suffix = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 4)
    .toUpperCase();
  return `CAJA-${suffix}`;
}

/**
 * Returns a stable per-installation terminal ID used as the offline folio prefix.
 * Stored in localStorage (falls back to CAJA-01 when storage is unavailable).
 */
export function getOrCreateTerminalId(storage: TerminalStorage | null = defaultStorage()): string {
  if (!storage) return FALLBACK_TERMINAL_ID;
  try {
    const existing = storage.getItem(TERMINAL_STORAGE_KEY);
    if (isValidTerminalId(existing)) return existing;
    const generated = generateTerminalId();
    storage.setItem(TERMINAL_STORAGE_KEY, generated);
    return generated;
  } catch {
    return FALLBACK_TERMINAL_ID;
  }
}
