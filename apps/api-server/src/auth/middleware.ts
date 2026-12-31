import type { RequestHandler, Response } from 'express';
import { buildProblem, sendProblem } from '../http/problem-details';
import type { AccessTokenClaims, AccessTokenService } from './token-service';

/**
 * Enforces a signed bearer JWT and stores the verified claims in
 * `res.locals.auth`. Tenant/role/terminal claims are never read from headers
 * or body fields supplied by the client.
 */
export function requireBearerAuth(tokenService: AccessTokenService): RequestHandler {
  return async (req, res, next) => {
    const header = req.header('authorization');
    const match = header ? /^Bearer ([A-Za-z0-9._~-]+)$/.exec(header) : null;
    if (!match) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      sendProblem(
        res,
        buildProblem({
          status: 401,
          code: 'AUTH_TOKEN_INVALID',
          detail: 'Se requiere un token Bearer valido',
          instance: req.path,
          requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
        }),
      );
      return;
    }

    try {
      const claims = await tokenService.verify(match[1]!);
      res.locals.auth = claims;
      next();
    } catch {
      res.setHeader('WWW-Authenticate', 'Bearer error="invalid_token"');
      sendProblem(
        res,
        buildProblem({
          status: 401,
          code: 'AUTH_TOKEN_INVALID',
          detail: 'El token de acceso no es valido o expiro',
          instance: req.path,
          requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
        }),
      );
    }
  };
}

export function getAuthContext(res: Response): AccessTokenClaims {
  const claims = res.locals.auth as AccessTokenClaims | undefined;
  if (!claims) {
    throw new Error('requireBearerAuth middleware was not applied to this route');
  }
  return claims;
}
