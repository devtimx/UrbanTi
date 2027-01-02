import { describe, expect, it, vi } from 'vitest';
import {
  ApiNetworkError,
  ApiProblemError,
  CloudSessionExpiredError,
  type CloudLoginInput,
  type CloudLoginResponse,
  type CloudRefreshResponse,
} from '@/sync/api-client';
import {
  ACCESS_TOKEN_REFRESH_SKEW_MS,
  CLOUD_SESSION_STORAGE_KEY,
  CloudSessionManager,
  type CloudAuthApi,
  type CloudSessionStorage,
} from '@/sync/cloud-session';

const TENANT_ID = '01900000-0000-7000-8000-000000000001';
const USER_ID = '01900000-0000-7000-8000-000000000102';

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const storage: CloudSessionStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
  return { storage, values };
}

function loginResponse(overrides: Partial<CloudLoginResponse> = {}): CloudLoginResponse {
  return {
    accessToken: 'access-token-1',
    tokenType: 'Bearer',
    expiresInSeconds: 900,
    accessTokenExpiresAt: '2030-01-15T10:15:00.000Z',
    refreshToken: 'refresh-token-1',
    refreshExpiresInSeconds: 2_592_000,
    refreshTokenExpiresAt: '2030-02-14T10:00:00.000Z',
    lease: {
      tenantId: TENANT_ID,
      userId: USER_ID,
      role: 'DISPATCHER',
      terminalId: 'CAJA-01',
      issuedAt: '2030-01-15T10:00:00.000Z',
      expiresAt: '2030-01-15T22:00:00.000Z',
    },
    user: {
      id: USER_ID,
      tenantId: TENANT_ID,
      fullName: 'Ana Torres',
      role: 'DISPATCHER',
      isActive: true,
    },
    ...overrides,
  };
}

function refreshResponse(index: number): CloudRefreshResponse {
  return {
    accessToken: `access-token-${index}`,
    tokenType: 'Bearer',
    expiresInSeconds: 900,
    accessTokenExpiresAt: `2030-01-15T10:${String(14 + index).padStart(2, '0')}:00.000Z`,
    refreshToken: `refresh-token-${index}`,
    refreshExpiresInSeconds: 2_592_000,
    refreshTokenExpiresAt: '2030-02-14T10:00:00.000Z',
    user: loginResponse().user,
  };
}

function fakeApi(overrides: Partial<CloudAuthApi> = {}): CloudAuthApi {
  return {
    login: vi.fn(async () => loginResponse()),
    refresh: vi.fn(async () => refreshResponse(2)),
    logout: vi.fn(async () => undefined),
    ...overrides,
  };
}

const LOGIN_INPUT: CloudLoginInput = {
  tenantId: TENANT_ID,
  userId: USER_ID,
  pin: '135790',
  terminalId: 'CAJA-01',
};

describe('CloudSessionManager', () => {
  it('logs in, persists the session and exposes only a safe snapshot without tokens', async () => {
    const api = fakeApi();
    const { storage, values } = memoryStorage();
    const changes: unknown[] = [];
    const manager = new CloudSessionManager({
      api,
      storage,
      now: () => Date.parse('2030-01-15T10:00:00.000Z'),
      onChanged: (info) => changes.push(info),
    });

    const info = await manager.login(LOGIN_INPUT);
    expect(api.login).toHaveBeenCalledWith(LOGIN_INPUT);
    expect(info).toMatchObject({
      authenticated: true,
      expired: false,
      tenantId: TENANT_ID,
      userId: USER_ID,
      terminalId: 'CAJA-01',
      fullName: 'Ana Torres',
      role: 'DISPATCHER',
    });
    expect(JSON.stringify(info)).not.toContain('access-token-1');
    expect(JSON.stringify(info)).not.toContain('refresh-token-1');
    expect(JSON.stringify(changes)).not.toContain('access-token-1');

    const persisted = JSON.parse(values.get(CLOUD_SESSION_STORAGE_KEY) ?? '{}');
    expect(persisted).toMatchObject({
      accessToken: 'access-token-1',
      refreshToken: 'refresh-token-1',
    });
    expect(manager.hasSession()).toBe(true);
    expect(await manager.getAccessToken()).toBe('access-token-1');
    expect(api.refresh).not.toHaveBeenCalled();
  });

  it('uses single-flight refresh rotation when concurrent callers need a fresh token', async () => {
    let resolveRefresh: ((value: CloudRefreshResponse) => void) | null = null;
    const refresh = vi.fn(
      () =>
        new Promise<CloudRefreshResponse>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const api = fakeApi({ refresh });
    const { storage, values } = memoryStorage();
    const nowMs = Date.parse('2030-01-15T10:14:40.000Z'); // inside 30s skew
    const manager = new CloudSessionManager({ api, storage, now: () => nowMs });
    await manager.login(LOGIN_INPUT);

    const pending = Promise.all([
      manager.getAccessToken(),
      manager.getAccessToken(),
      manager.refreshAccessToken(),
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith('refresh-token-1');
    resolveRefresh!(refreshResponse(2));

    await expect(pending).resolves.toEqual(['access-token-2', 'access-token-2', 'access-token-2']);
    expect(refresh).toHaveBeenCalledTimes(1);
    const persisted = JSON.parse(values.get(CLOUD_SESSION_STORAGE_KEY) ?? '{}');
    expect(persisted.refreshToken).toBe('refresh-token-2');
    expect(persisted.accessToken).toBe('access-token-2');
  });

  it('reports the access token without refreshing while outside the skew window', async () => {
    const api = fakeApi();
    const { storage } = memoryStorage();
    const manager = new CloudSessionManager({
      api,
      storage,
      now: () => Date.parse('2030-01-15T10:00:00.000Z'),
    });
    await manager.login(LOGIN_INPUT);
    expect(Date.parse('2030-01-15T10:15:00.000Z') - Date.parse('2030-01-15T10:00:00.000Z')).toBeGreaterThan(
      ACCESS_TOKEN_REFRESH_SKEW_MS,
    );
    expect(await manager.getAccessToken()).toBe('access-token-1');
    expect(api.refresh).not.toHaveBeenCalled();
  });

  it('expires and clears local credentials on refresh token reuse or revocation', async () => {
    for (const code of ['REFRESH_TOKEN_REUSED', 'REFRESH_TOKEN_INVALID', 'USER_INACTIVE']) {
      const api = fakeApi({
        refresh: vi.fn(async () => {
          throw new ApiProblemError(401, {
            code,
            detail: 'Refresh rejected',
            status: 401,
          });
        }),
      });
      const { storage, values } = memoryStorage();
      const onExpired = vi.fn();
      const manager = new CloudSessionManager({
        api,
        storage,
        now: () => Date.parse('2030-01-15T10:00:00.000Z'),
        onExpired,
      });
      await manager.login(LOGIN_INPUT);

      await expect(manager.refreshAccessToken()).rejects.toBeInstanceOf(CloudSessionExpiredError);
      expect(manager.getInfo()).toMatchObject({ authenticated: false, expired: true });
      expect(values.has(CLOUD_SESSION_STORAGE_KEY)).toBe(false);
      expect(onExpired).toHaveBeenCalledWith(code);
      await expect(manager.getAccessToken()).resolves.toBeNull();
    }
  });

  it('does not expire on transient network errors during refresh', async () => {
    const refresh = vi
      .fn<CloudAuthApi['refresh']>()
      .mockRejectedValueOnce(new ApiNetworkError())
      .mockResolvedValueOnce(refreshResponse(2));
    const api = fakeApi({ refresh });
    const { storage, values } = memoryStorage();
    const manager = new CloudSessionManager({
      api,
      storage,
      now: () => Date.parse('2030-01-15T10:14:40.000Z'),
    });
    await manager.login(LOGIN_INPUT);

    await expect(manager.refreshAccessToken()).rejects.toBeInstanceOf(ApiNetworkError);
    expect(manager.getInfo()).toMatchObject({ authenticated: true, expired: false });
    expect(values.has(CLOUD_SESSION_STORAGE_KEY)).toBe(true);
    await expect(manager.getAccessToken()).resolves.toBe('access-token-2');
  });

  it('expires only on 401 AUTH_TOKEN_INVALID API failures', async () => {
    const api = fakeApi();
    const { storage } = memoryStorage();
    const manager = new CloudSessionManager({ api, storage });
    await manager.login(LOGIN_INPUT);

    expect(manager.expireIfAuthFailure(new ApiNetworkError())).toBe(false);
    expect(manager.expireIfAuthFailure(new ApiProblemError(403, { code: 'FORBIDDEN_ROLE' }))).toBe(false);
    expect(manager.expireIfAuthFailure(new ApiProblemError(401, { code: 'AUTH_TOKEN_INVALID' }))).toBe(true);
    expect(manager.getInfo()).toMatchObject({ authenticated: false, expired: true });
  });

  it('ignores expired stored sessions and validates malformed stored payloads', () => {
    const valid = {
      tenantId: TENANT_ID,
      userId: USER_ID,
      terminalId: 'CAJA-01',
      role: 'DISPATCHER',
      fullName: 'Ana Torres',
      accessToken: 'access-token-1',
      accessTokenExpiresAt: '2030-01-15T10:15:00.000Z',
      refreshToken: 'refresh-token-1',
      refreshTokenExpiresAt: '2030-02-14T10:00:00.000Z',
    };
    const expired = memoryStorage({
      [CLOUD_SESSION_STORAGE_KEY]: JSON.stringify(valid),
    });
    const manager = new CloudSessionManager({
      api: fakeApi(),
      storage: expired.storage,
      now: () => Date.parse('2030-02-15T10:00:00.000Z'),
    });
    expect(manager.getInfo()).toMatchObject({ authenticated: false, expired: false });
    expect(manager.hasSession()).toBe(false);

    const malformed = memoryStorage({ [CLOUD_SESSION_STORAGE_KEY]: '{"accessToken":123}' });
    const malformedManager = new CloudSessionManager({ api: fakeApi(), storage: malformed.storage });
    expect(malformedManager.getInfo().authenticated).toBe(false);
  });

  it('clears local credentials on logout even when remote revocation fails', async () => {
    const logout = vi.fn(async () => {
      throw new ApiNetworkError();
    });
    const api = fakeApi({ logout });
    const { storage, values } = memoryStorage();
    const manager = new CloudSessionManager({ api, storage });
    await manager.login(LOGIN_INPUT);

    await expect(manager.logout()).resolves.toBeUndefined();
    expect(logout).toHaveBeenCalledWith('refresh-token-1');
    expect(values.has(CLOUD_SESSION_STORAGE_KEY)).toBe(false);
    expect(manager.getInfo()).toMatchObject({ authenticated: false, expired: false });
  });
});
