import { USER_ROLES, type UserRole } from '@urbanti/shared-domain';
import { z } from 'zod';
import {
  ApiNetworkError,
  ApiProblemError,
  CloudSessionExpiredError,
  type CloudLoginInput,
  type CloudLoginResponse,
  type CloudRefreshResponse,
  type CloudTokens,
} from './api-client';

export const CLOUD_SESSION_STORAGE_KEY = 'urbanti.cloud-session.v1';
/** Refresh proactively a little before the short-lived access token expires. */
export const ACCESS_TOKEN_REFRESH_SKEW_MS = 30_000;

export interface CloudSessionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): CloudSessionStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function memoryStorage(): CloudSessionStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

const storedSessionSchema = z.object({
  tenantId: z.string().min(1),
  userId: z.string().min(1),
  terminalId: z.string().min(1),
  role: z.enum(USER_ROLES),
  fullName: z.string().min(1),
  accessToken: z.string().min(1),
  accessTokenExpiresAt: z.string().min(1),
  refreshToken: z.string().min(1),
  refreshTokenExpiresAt: z.string().min(1),
});

export interface StoredCloudSession {
  tenantId: string;
  userId: string;
  terminalId: string;
  role: UserRole;
  fullName: string;
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
}

/** Safe UI snapshot: never exposes access or refresh tokens. */
export interface CloudSessionInfo {
  authenticated: boolean;
  expired: boolean;
  tenantId: string | null;
  userId: string | null;
  terminalId: string | null;
  fullName: string | null;
  role: UserRole | null;
  accessTokenExpiresAt: string | null;
  refreshTokenExpiresAt: string | null;
}

export interface CloudAuthApi {
  login(input: CloudLoginInput): Promise<CloudLoginResponse>;
  refresh(refreshToken: string): Promise<CloudRefreshResponse>;
  logout(refreshToken: string): Promise<void>;
}

export interface CloudSessionOptions {
  api: CloudAuthApi;
  storage?: CloudSessionStorage | null;
  now?: () => number;
  onExpired?: (code: string) => void;
  onChanged?: (info: CloudSessionInfo) => void;
}

function parseStored(raw: string | null, nowMs: number): StoredCloudSession | null {
  if (!raw) return null;
  try {
    const parsed = storedSessionSchema.parse(JSON.parse(raw));
    const refreshExpires = Date.parse(parsed.refreshTokenExpiresAt);
    const accessExpires = Date.parse(parsed.accessTokenExpiresAt);
    if (!Number.isFinite(refreshExpires) || !Number.isFinite(accessExpires)) return null;
    if (refreshExpires <= nowMs) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Owns the cloud access/refresh token pair. Refresh rotation is single-flight
 * so concurrent API requests never replay a rotated token (which the API
 * treats as reuse and punishes by revoking the whole token family). Tokens
 * are never logged or included in errors.
 */
export class CloudSessionManager {
  private readonly api: CloudAuthApi;
  private readonly storage: CloudSessionStorage;
  private readonly now: () => number;
  private readonly onExpired?: (code: string) => void;
  private readonly onChanged?: (info: CloudSessionInfo) => void;
  private session: StoredCloudSession | null;
  private refreshPromise: Promise<string> | null = null;
  private expired = false;

  constructor(options: CloudSessionOptions) {
    this.api = options.api;
    this.storage = options.storage ?? defaultStorage() ?? memoryStorage();
    this.now = options.now ?? (() => Date.now());
    this.onExpired = options.onExpired;
    this.onChanged = options.onChanged;
    this.session = parseStored(this.safeGet(CLOUD_SESSION_STORAGE_KEY), this.now());
  }

  private safeGet(key: string): string | null {
    try {
      return this.storage.getItem(key);
    } catch {
      return null;
    }
  }

  private safeSet(key: string, value: string): void {
    try {
      this.storage.setItem(key, value);
    } catch {
      // The in-memory session keeps working for the current run.
    }
  }

  private safeRemove(key: string): void {
    try {
      this.storage.removeItem(key);
    } catch {
      // Ignore storage failures while clearing credentials.
    }
  }

  private persist(session: StoredCloudSession | null): void {
    if (session) this.safeSet(CLOUD_SESSION_STORAGE_KEY, JSON.stringify(session));
    else this.safeRemove(CLOUD_SESSION_STORAGE_KEY);
  }

  private emitChanged(): void {
    this.onChanged?.(this.getInfo());
  }

  getInfo(): CloudSessionInfo {
    if (!this.session) {
      return {
        authenticated: false,
        expired: this.expired,
        tenantId: null,
        userId: null,
        terminalId: null,
        fullName: null,
        role: null,
        accessTokenExpiresAt: null,
        refreshTokenExpiresAt: null,
      };
    }
    return {
      authenticated: true,
      expired: false,
      tenantId: this.session.tenantId,
      userId: this.session.userId,
      terminalId: this.session.terminalId,
      fullName: this.session.fullName,
      role: this.session.role,
      accessTokenExpiresAt: this.session.accessTokenExpiresAt,
      refreshTokenExpiresAt: this.session.refreshTokenExpiresAt,
    };
  }

  hasSession(): boolean {
    if (this.session && Date.parse(this.session.refreshTokenExpiresAt) <= this.now()) {
      this.expire('REFRESH_TOKEN_EXPIRED');
    }
    return this.session !== null;
  }

  isExpired(): boolean {
    return this.expired;
  }

  private tokensFrom(response: CloudTokens): CloudTokens {
    return {
      accessToken: response.accessToken,
      tokenType: response.tokenType,
      expiresInSeconds: response.expiresInSeconds,
      accessTokenExpiresAt: response.accessTokenExpiresAt,
      refreshToken: response.refreshToken,
      refreshExpiresInSeconds: response.refreshExpiresInSeconds,
      refreshTokenExpiresAt: response.refreshTokenExpiresAt,
    };
  }

  async login(input: CloudLoginInput): Promise<CloudSessionInfo> {
    const response = await this.api.login(input);
    const session: StoredCloudSession = {
      tenantId: response.lease.tenantId,
      userId: response.lease.userId,
      terminalId: response.lease.terminalId,
      role: response.lease.role,
      fullName: response.user.fullName,
      accessToken: response.accessToken,
      accessTokenExpiresAt: response.accessTokenExpiresAt,
      refreshToken: response.refreshToken,
      refreshTokenExpiresAt: response.refreshTokenExpiresAt,
    };
    this.session = session;
    this.expired = false;
    this.persist(session);
    this.emitChanged();
    return this.getInfo();
  }

  private expire(code: string): void {
    const hadSession = this.session !== null;
    const wasExpired = this.expired;
    this.session = null;
    this.refreshPromise = null;
    this.expired = true;
    this.persist(null);
    if (hadSession || !wasExpired) {
      this.onExpired?.(code);
      this.emitChanged();
    }
  }

  private shouldExpireOnError(error: unknown): boolean {
    if (!(error instanceof ApiProblemError)) return false;
    if (error.status === 401 || error.status === 403) {
      return (
        error.code.startsWith('REFRESH_TOKEN') ||
        error.code.startsWith('USER_') ||
        error.code === 'FORBIDDEN_ROLE' ||
        error.code === 'AUTH_TOKEN_INVALID'
      );
    }
    return error.code === 'VALIDATION_ERROR';
  }

  /**
   * Returns a valid access token, rotating the refresh token when the access
   * token is near expiry. Concurrent callers share one in-flight refresh.
   */
  async getAccessToken(): Promise<string | null> {
    const session = this.session;
    if (!session) return null;

    const refreshExpiresAt = Date.parse(session.refreshTokenExpiresAt);
    if (!Number.isFinite(refreshExpiresAt) || refreshExpiresAt <= this.now()) {
      this.expire('REFRESH_TOKEN_EXPIRED');
      throw new CloudSessionExpiredError('REFRESH_TOKEN_EXPIRED');
    }

    const accessExpiresAt = Date.parse(session.accessTokenExpiresAt);
    if (Number.isFinite(accessExpiresAt) && accessExpiresAt - this.now() > ACCESS_TOKEN_REFRESH_SKEW_MS) {
      return session.accessToken;
    }
    return this.refreshAccessToken();
  }

  /** Single-flight refresh rotation. Returns the fresh access token. */
  async refreshAccessToken(): Promise<string> {
    if (this.refreshPromise) return this.refreshPromise;
    const session = this.session;
    if (!session) {
      throw new CloudSessionExpiredError();
    }

    const task = (async () => {
      try {
        const rotated = await this.api.refresh(session.refreshToken);
        const current = this.tokensFrom(rotated);
        const next: StoredCloudSession = {
          ...session,
          role: rotated.user.role,
          fullName: rotated.user.fullName,
          accessToken: current.accessToken,
          accessTokenExpiresAt: current.accessTokenExpiresAt,
          refreshToken: current.refreshToken,
          refreshTokenExpiresAt: current.refreshTokenExpiresAt,
        };
        this.session = next;
        this.expired = false;
        this.persist(next);
        this.emitChanged();
        return next.accessToken;
      } catch (error) {
        if (this.shouldExpireOnError(error)) {
          const code = error instanceof ApiProblemError ? error.code : 'SESSION_EXPIRED';
          this.expire(code);
          throw new CloudSessionExpiredError(code);
        }
        throw error;
      } finally {
        this.refreshPromise = null;
      }
    })();

    this.refreshPromise = task;
    return task;
  }

  /**
   * Expires the local cloud session when an authenticated API call is rejected
   * with `AUTH_TOKEN_INVALID`, notifying UI listeners immediately. Returns true
   * when the session was expired by this failure.
   */
  expireIfAuthFailure(error: unknown): boolean {
    if (!(error instanceof ApiProblemError)) return false;
    if (error.status !== 401 || error.code !== 'AUTH_TOKEN_INVALID') return false;
    if (this.session !== null || !this.expired) {
      this.expire(error.code);
    }
    return true;
  }

  /**
   * Revokes the cloud family when possible and always clears local credentials
   * so a signed-out terminal cannot keep syncing. Network errors are swallowed
   * on logout; the opaque refresh token is never logged.
   */
  async logout(): Promise<void> {
    const token = this.session?.refreshToken ?? null;
    this.session = null;
    this.expired = false;
    this.refreshPromise = null;
    this.persist(null);
    this.emitChanged();
    if (token) {
      try {
        await this.api.logout(token);
      } catch (error) {
        if (!(error instanceof ApiNetworkError) && !(error instanceof ApiProblemError)) {
          throw error;
        }
      }
    }
  }
}
