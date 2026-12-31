import express, { type Express } from 'express';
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

export interface AppDependencies {
  database?: DatabaseHealthCheck;
  logger?: Logger;
  clock?: () => Date;
}

/**
 * Express application factory for the UrbanTi cloud API. Fase 1 only exposes
 * liveness/readiness plus shared error/Problem Details contracts; domain
 * endpoints (sync upload, webhooks, auth) are added in later phases using
 * the same error boundary and Zod validation schemas.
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

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}
