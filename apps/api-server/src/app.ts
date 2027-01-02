import express, { type Express } from 'express';
import type {
  AuthenticateWithPinUseCase,
  DeleteSyncedTicketUseCase,
  IssueRefreshTokenUseCase,
  ListTicketChangesUseCase,
  PatchSyncedTicketUseCase,
  ReconcileSyncedPosTicketUseCase,
  RevokeRefreshTokenUseCase,
  RotateRefreshTokenUseCase,
} from '@urbanti/shared-domain';
import type { AccessTokenService } from './auth/token-service';
import { createAuthRouter } from './http/auth-routes';
import { createSyncRouter } from './http/sync-routes';
import {
  buildProblem,
  createErrorHandler,
  notFoundHandler,
  requestContext,
  sendProblem,
  type Logger,
} from './http/problem-details';

export const SERVICE_NAME = 'urbanti-api';
export const SERVICE_VERSION = '1.0.0';

export interface DatabaseHealthCheck {
  ping(): Promise<void>;
}

/**
 * Domain services required to expose authenticated/auth endpoints. Tests inject
 * in-memory-backed use cases; production wires PostgreSQL repositories.
 */
export interface ApiServices {
  tokenService: AccessTokenService;
  authenticateWithPin: Pick<AuthenticateWithPinUseCase, 'execute'>;
  issueRefreshToken: Pick<IssueRefreshTokenUseCase, 'execute'>;
  rotateRefreshToken: Pick<RotateRefreshTokenUseCase, 'execute'>;
  revokeRefreshToken: Pick<RevokeRefreshTokenUseCase, 'execute'>;
  reconcileSyncedTicket: Pick<ReconcileSyncedPosTicketUseCase, 'execute'>;
  patchSyncedTicket: Pick<PatchSyncedTicketUseCase, 'execute'>;
  deleteSyncedTicket: Pick<DeleteSyncedTicketUseCase, 'execute'>;
  listTicketChanges: Pick<ListTicketChangesUseCase, 'execute'>;
}

export interface AppDependencies {
  database?: DatabaseHealthCheck;
  services?: ApiServices;
  logger?: Logger;
  clock?: () => Date;
  /** Optional per-branch API keys enforced on `/api/sync/*`. */
  branchApiKeys?: Readonly<Record<string, string>>;
}

/**
 * Express application factory for the UrbanTi cloud API. Without a database
 * and services only liveness/readiness probes are exposed; with services the
 * PIN login and offline sync upload routes are mounted under /api.
 */
export function createApp(deps: AppDependencies = {}): Express {
  const logger = deps.logger ?? console;
  const clock = deps.clock ?? (() => new Date());

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);

  app.use(requestContext);
  app.use(express.json({ limit: '100kb', strict: true }));

  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      timestamp: clock().toISOString(),
    });
  });

  app.get('/ready', async (_req, res) => {
    if (!deps.database) {
      sendProblem(
        res,
        buildProblem({
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          detail: 'La base de datos no esta configurada',
          instance: '/ready',
          requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
        }),
      );
      return;
    }

    try {
      await deps.database.ping();
      res.status(200).json({ status: 'ready', checks: { database: 'ok' } });
    } catch (error) {
      logger.error('[urbanti-api] verificacion de base de datos fallida', {
        name: error instanceof Error ? error.name : 'UnknownError',
      });
      sendProblem(
        res,
        buildProblem({
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          detail: 'La base de datos no esta disponible',
          instance: '/ready',
          requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
        }),
      );
    }
  });

  if (deps.services) {
    app.use(
      '/api/auth',
      createAuthRouter({
        authenticateWithPin: deps.services.authenticateWithPin,
        issueRefreshToken: deps.services.issueRefreshToken,
        rotateRefreshToken: deps.services.rotateRefreshToken,
        revokeRefreshToken: deps.services.revokeRefreshToken,
        tokenService: deps.services.tokenService,
      }),
    );
    app.use(
      '/api/sync',
      createSyncRouter({
        tokenService: deps.services.tokenService,
        reconcileSyncedTicket: deps.services.reconcileSyncedTicket,
        patchSyncedTicket: deps.services.patchSyncedTicket,
        deleteSyncedTicket: deps.services.deleteSyncedTicket,
        listTicketChanges: deps.services.listTicketChanges,
        branchApiKeys: deps.branchApiKeys,
      }),
    );
  }

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}
