import { create } from 'zustand';
import { USER_ROLES, type AuthLease, type PinLoginResult, type UserRole } from '@urbanti/shared-domain';
import { getOrCreateTerminalId, isValidTerminalId } from '@/infra/terminal';

export const SESSION_STORAGE_KEY = 'urbanti.session.v2';

export interface PosSession extends AuthLease {
  fullName: string;
}

export interface SessionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): SessionStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/** Offline authorization lease must be unexpired relative to the local clock. */
export function isLeaseValid(lease: Pick<AuthLease, 'expiresAt'>, nowMs: number): boolean {
  const expiresAtMs = Date.parse(lease.expiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

export function sessionFromLogin(result: PinLoginResult): PosSession {
  return {
    ...result.lease,
    fullName: result.user.fullName,
  };
}

/** Validates persisted session shape and lease expiry; returns null for tampered or expired data. */
export function parseStoredSession(raw: string | null, nowMs: number): PosSession | null {
  if (!raw) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const value = data as Record<string, unknown>;
  const stringKeys = ['tenantId', 'userId', 'terminalId', 'issuedAt', 'expiresAt', 'fullName'] as const;
  for (const key of stringKeys) {
    if (typeof value[key] !== 'string' || (value[key] as string).length === 0) return null;
  }
  if (typeof value.role !== 'string' || !(USER_ROLES as readonly string[]).includes(value.role)) return null;
  if (!isValidTerminalId(value.terminalId as string)) return null;
  if (!Number.isFinite(Date.parse(value.issuedAt as string)) || !Number.isFinite(Date.parse(value.expiresAt as string))) {
    return null;
  }
  const session: PosSession = {
    tenantId: value.tenantId as string,
    userId: value.userId as string,
    role: value.role as UserRole,
    terminalId: value.terminalId as string,
    issuedAt: value.issuedAt as string,
    expiresAt: value.expiresAt as string,
    fullName: value.fullName as string,
  };
  return isLeaseValid(session, nowMs) ? session : null;
}

export function readStoredSession(storage: SessionStorage | null = defaultStorage(), nowMs = Date.now()): PosSession | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SESSION_STORAGE_KEY);
    const session = parseStoredSession(raw, nowMs);
    if (!session && raw !== null) storage.removeItem(SESSION_STORAGE_KEY);
    return session;
  } catch {
    return null;
  }
}

interface SessionState {
  session: PosSession | null;
  terminalId: string;
  login(result: PinLoginResult): void;
  signOut(): void;
  /** Drops the session when its offline lease expires while the app stays open. */
  refreshValidity(nowMs?: number): boolean;
}

const initialSession = readStoredSession();

/** Authenticated operator session bound to this installation's terminal ID. */
export const useSessionStore = create<SessionState>((set, get) => ({
  session: initialSession,
  terminalId: initialSession?.terminalId ?? getOrCreateTerminalId(),
  login(result) {
    const session = sessionFromLogin(result);
    try {
      defaultStorage()?.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    } catch {
      // Session still works for the current tab if storage is blocked.
    }
    set({ session, terminalId: session.terminalId });
  },
  signOut() {
    try {
      defaultStorage()?.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage failures while logging out.
    }
    set({ session: null });
  },
  refreshValidity(nowMs = Date.now()) {
    const current = get().session;
    if (!current) return false;
    if (isLeaseValid(current, nowMs)) return true;
    try {
      defaultStorage()?.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage failures on expiry.
    }
    set({ session: null });
    return false;
  },
}));
