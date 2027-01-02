import { timingSafeEqual } from 'node:crypto';
import type { RequestHandler, Response } from 'express';
import { buildProblem, sendProblem } from '../http/problem-details';
import type { AccessTokenClaims, AccessTokenService } from './token-service';

function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = Buffer.from(a, 'utf8');
  const bBytes = Buffer.from(b, 'utf8');
  if (aBytes.length !== bBytes.length) return false;
  return timingSafeEqual(aBytes, bBytes);
}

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

/**
 * Optional per-branch second factor for `/api/sync/*`. When `branchApiKeys` is
 * empty the middleware is a passthrough (development/local mode). When
 * configured, every sync request must send `X-Branch-Api-Key` matching the key
 * registered for the authenticated token's `terminalId` claim. Keys are
 * compared in constant time and never echoed in responses or logs.
 */
export function requireBranchApiKey(branchApiKeys: Readonly<Record<string, string>>): RequestHandler {
  const configured = Object.keys(branchApiKeys).length > 0;
  return (req, res, next) => {
    if (!configured) {
      next();
      return;
    }
    const auth = res.locals.auth as AccessTokenClaims | undefined;
    const expected = auth ? branchApiKeys[auth.terminalId] : undefined;
    const provided = req.header('x-branch-api-key');
    const valid =
      typeof expected === 'string' &&
      typeof provided === 'string' &&
      provided.length > 0 &&
      constantTimeEqual(provided, expected);
    if (!valid) {
      res.setHeader('WWW-Authenticate', 'BranchApiKey');
      sendProblem(
        res,
        buildProblem({
          status: 401,
          code: 'AUTH_API_KEY_INVALID',
          detail: 'API Key de sucursal ausente o invalida',
          instance: req.path,
          requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
        }),
      );
      return;
    }
    next();
  };
}

export function getAuthContext(res: Response): AccessTokenClaims {
  const claims = res.locals.auth as AccessTokenClaims | undefined;
  if (!claims) {
    throw new Error('requireBearerAuth middleware was not applied to this route');
  }
  return claims;
}
