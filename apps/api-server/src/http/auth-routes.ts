import { Router } from 'express';
import {
  parseWithSchema,
  pinLoginInputSchema,
  refreshTokenInputSchema,
  type AuthenticatedUser,
  type AuthenticateWithPinUseCase,
  type IssueRefreshTokenUseCase,
  type PinLoginResult,
  type RevokeRefreshTokenUseCase,
  type RotateRefreshTokenUseCase,
} from '@urbanti/shared-domain';
import type { AccessTokenService, IssuedAccessToken } from '../auth/token-service';

export interface AuthRouterDependencies {
  authenticateWithPin: Pick<AuthenticateWithPinUseCase, 'execute'>;
  issueRefreshToken: Pick<IssueRefreshTokenUseCase, 'execute'>;
  rotateRefreshToken: Pick<RotateRefreshTokenUseCase, 'execute'>;
  revokeRefreshToken: Pick<RevokeRefreshTokenUseCase, 'execute'>;
  tokenService: AccessTokenService;
}

export interface LoginResponse extends PinLoginResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshExpiresInSeconds: number;
  refreshTokenExpiresAt: string;
}

export interface RefreshResponse {
  accessToken: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshExpiresInSeconds: number;
  refreshTokenExpiresAt: string;
  user: AuthenticatedUser;
}

/**
 * PIN login and cloud session lifecycle. Login validates the PIN through the
 * same domain use case as the offline POS (role check, tenant isolation and
 * audit-based lockout) and issues a short-lived access token plus an opaque
 * rotating refresh token. Only refresh-token hashes are persisted. Refresh
 * rotates atomically and treats replay of an already rotated token as reuse,
 * revoking the whole family; logout revokes the family idempotently.
 */
export function createAuthRouter(deps: AuthRouterDependencies): Router {
  const router = Router();

  router.post('/login', async (req, res) => {
    const input = parseWithSchema(pinLoginInputSchema, req.body);
    const result = await deps.authenticateWithPin.execute(input);
    const token: IssuedAccessToken = await deps.tokenService.issue({
      userId: result.user.id,
      tenantId: result.user.tenantId,
      role: result.user.role,
      terminalId: result.lease.terminalId,
    });
    const session = await deps.issueRefreshToken.execute({
      tenantId: result.user.tenantId,
      userId: result.user.id,
      terminalId: result.lease.terminalId,
    });

    const body: LoginResponse = {
      accessToken: token.token,
      tokenType: 'Bearer',
      expiresInSeconds: token.expiresInSeconds,
      accessTokenExpiresAt: token.expiresAt,
      refreshToken: session.refreshToken,
      refreshExpiresInSeconds: session.refreshExpiresInSeconds,
      refreshTokenExpiresAt: session.refreshTokenExpiresAt,
      lease: result.lease,
      user: result.user,
    };
    res.status(200).json(body);
  });

  router.post('/refresh', async (req, res) => {
    const input = parseWithSchema(refreshTokenInputSchema, req.body);
    const rotated = await deps.rotateRefreshToken.execute(input);
    const token: IssuedAccessToken = await deps.tokenService.issue({
      userId: rotated.user.id,
      tenantId: rotated.user.tenantId,
      role: rotated.user.role,
      terminalId: rotated.terminalId,
    });

    const body: RefreshResponse = {
      accessToken: token.token,
      tokenType: 'Bearer',
      expiresInSeconds: token.expiresInSeconds,
      accessTokenExpiresAt: token.expiresAt,
      refreshToken: rotated.refreshToken,
      refreshExpiresInSeconds: rotated.refreshExpiresInSeconds,
      refreshTokenExpiresAt: rotated.refreshTokenExpiresAt,
      user: rotated.user,
    };
    res.status(200).json(body);
  });

  router.post('/logout', async (req, res) => {
    const input = parseWithSchema(refreshTokenInputSchema, req.body);
    await deps.revokeRefreshToken.execute(input);
    res.status(204).end();
  });

  return router;
}
