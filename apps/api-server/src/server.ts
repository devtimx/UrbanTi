import { Pool } from 'pg';
import {
  AuthenticateWithPinUseCase,
  DeleteSyncedTicketUseCase,
  IssueRefreshTokenUseCase,
  ListTicketChangesUseCase,
  PatchSyncedTicketUseCase,
  ReconcileSyncedPosTicketUseCase,
  RevokeRefreshTokenUseCase,
  RotateRefreshTokenUseCase,
  type Clock,
  type IdGenerator,
} from '@urbanti/shared-domain';
import { createApp, type ApiServices, type DatabaseHealthCheck } from './app';
import { createAccessTokenService } from './auth/token-service';
import { loadConfig } from './config';
import { createPostgresClient } from './db/client';
import { createPostgresUnitOfWork } from './db/unit-of-work';
import { createNodePinHasher } from './infra/pin-pbkdf2';
import { createNodeQrTokenSigner } from './infra/qr-token';
import { createNodeRefreshTokenGenerator, createNodeRefreshTokenHasher } from './infra/refresh-token';
import { createUuidV7Generator } from './infra/uuidv7';

async function main(): Promise<void> {
  const config = loadConfig();
  let pool: Pool | undefined;
  let database: DatabaseHealthCheck | undefined;
  let services: ApiServices | undefined;

  if (config.databaseUrl && config.jwtSecret && config.qrSigningSecret) {
    const currentPool = new Pool({
      connectionString: config.databaseUrl,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      application_name: 'urbanti-api',
    });
    currentPool.on('error', (error) => {
      // Never log the connection string: it contains credentials.
      console.error('[urbanti-api] error inesperado en el pool de PostgreSQL', error.name);
    });
    pool = currentPool;
    database = {
      async ping() {
        await currentPool.query('SELECT 1');
      },
    };

    const clock: Clock = { now: () => new Date() };
    const ids: IdGenerator = createUuidV7Generator();
    const db = createPostgresClient(currentPool);
    const uow = createPostgresUnitOfWork(db, {
      lockTimeoutMs: config.dbLockTimeoutMs,
      statementTimeoutMs: config.dbStatementTimeoutMs,
    });
    const tokenService = createAccessTokenService({
      secret: config.jwtSecret,
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
      ttlSeconds: config.accessTokenTtlSeconds,
    });

    const refreshTokenDeps = {
      uow,
      clock,
      ids,
      generator: createNodeRefreshTokenGenerator(),
      hasher: createNodeRefreshTokenHasher(),
      config: { ttlSeconds: config.refreshTokenTtlSeconds },
    };

    services = {
      tokenService,
      authenticateWithPin: new AuthenticateWithPinUseCase({
        uow,
        clock,
        ids,
        pinHasher: createNodePinHasher(),
      }),
      issueRefreshToken: new IssueRefreshTokenUseCase(refreshTokenDeps),
      rotateRefreshToken: new RotateRefreshTokenUseCase(refreshTokenDeps),
      revokeRefreshToken: new RevokeRefreshTokenUseCase(refreshTokenDeps),
      reconcileSyncedTicket: new ReconcileSyncedPosTicketUseCase({
        uow,
        clock,
        ids,
        qrSigner: createNodeQrTokenSigner(config.qrSigningSecret),
      }),
      patchSyncedTicket: new PatchSyncedTicketUseCase({ uow, clock, ids }),
      deleteSyncedTicket: new DeleteSyncedTicketUseCase({ uow, clock, ids }),
      listTicketChanges: new ListTicketChangesUseCase({ uow }),
    };
  }

  const app = createApp({ database, services, branchApiKeys: config.branchApiKeys });
  const server = app.listen(config.port, config.host, () => {
    console.log(
      `[urbanti-api] escuchando en http://${config.host}:${config.port} (${config.nodeEnv})`,
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[urbanti-api] recibida senal ${signal}; cerrando servidor`);
    const forceExit = setTimeout(() => process.exit(1), 10_000);
    forceExit.unref();
    server.close((error) => {
      void (async () => {
        try {
          if (pool) await pool.end();
        } catch {
          // Pool shutdown errors should not mask a clean HTTP shutdown.
        }
        if (error) {
          console.error('[urbanti-api] error al cerrar el servidor HTTP');
          process.exit(1);
        }
        process.exit(0);
      })();
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'error desconocido';
  console.error('[urbanti-api] no se pudo iniciar el servidor', message);
  process.exit(1);
});
