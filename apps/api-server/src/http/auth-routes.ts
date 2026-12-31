import { Router } from 'express';
import {
  parseWithSchema,
  pinLoginInputSchema,
  type AuthenticateWithPinUseCase,
  type PinLoginResult,
} from '@urbanti/shared-domain';
import type { AccessTokenService, IssuedAccessToken } from '../auth/token-service';

export interface AuthRouterDependencies {
  authenticateWithPin: Pick<AuthenticateWithPinUseCase, 'execute'>;
  tokenService: AccessTokenService;
}

export interface LoginResponse extends PinLoginResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
  accessTokenExpiresAt: string;
}

/**
 * PIN login for cloud API access. Validates the PIN through the same domain
 * use case as the offline POS (role check, tenant isolation and audit-based
 * lockout) before issuing a signed access token. PINs and hashes are never
 * returned or logged.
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

    const body: LoginResponse = {
      accessToken: token.token,
      tokenType: 'Bearer',
      expiresInSeconds: token.expiresInSeconds,
      accessTokenExpiresAt: token.expiresAt,
      lease: result.lease,
      user: result.user,
    };
    res.status(200).json(body);
  });

  return router;
}
