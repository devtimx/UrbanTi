import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import pg from 'pg';

const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

const API_URL = process.env.API_URL ?? 'http://api:3000';
const WEB_URL = process.env.WEB_URL ?? 'http://web';
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error('[e2e] DATABASE_URL es obligatoria');
  process.exit(1);
}

const TENANT_ID = '01900000-0000-7000-8000-000000000001';
const DISPATCHER_ID = '01900000-0000-7000-8000-000000000102';
const DRIVER_USER_ID = '01900000-0000-7000-8000-000000000104';
const TRIP_ID = '01900000-0000-7000-8000-000000000501';
const TRIP_TOMORROW_ID = '01900000-0000-7000-8000-000000000504';
const STOP_S0 = '01900000-0000-7000-8000-000000000401';
const STOP_S2 = '01900000-0000-7000-8000-000000000403';
const STOP_S3 = '01900000-0000-7000-8000-000000000404';
const ONLINE_TICKET_ID = '01900000-0000-7000-8000-000000000701';
const BRANCH_IDS = [
  '01900000-0000-7000-8000-000000000801',
  '01900000-0000-7000-8000-000000000802',
  '01900000-0000-7000-8000-000000000803',
  '01900000-0000-7000-8000-000000000804',
  '01900000-0000-7000-8000-000000000805',
];
const DISPATCHER_PIN = '135790';
const DRIVER_PIN = '112233';

function decodeJwtPayload(token) {
  const segment = token.split('.')[1];
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForHttp(url, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'sin respuesta';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(1_000);
  }
  throw new Error(`Timeout esperando ${label} en ${url}: ${lastError}`);
}

async function requestJson(method, url, body, token) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, headers: response.headers, body: parsed, text };
}

function makePosTicket({
  id,
  saleGroupId,
  saleIdempotencyKey,
  folio,
  seatNumber,
  terminalId,
  createdAt,
}) {
  return {
    id,
    tenantId: TENANT_ID,
    tripId: TRIP_ID,
    saleGroupId,
    saleIdempotencyKey,
    cashShiftId: null,
    folio,
    seatNumber,
    originStopId: STOP_S0,
    destinationStopId: STOP_S3,
    passengerName: 'Cliente Prueba E2E',
    passengerPhone: '4431234567',
    passengerType: 'ADULT',
    priceCents: 6000,
    taxRateBps: 1600,
    taxCents: 828,
    paymentMethod: 'CASH',
    paymentStatus: 'PAID',
    saleChannel: 'POS_OFFLINE',
    status: 'ACTIVE',
    qrToken: `URBT1.${id}.offline-signature`,
    boardedAt: null,
    terminalId,
    createdByUserId: DISPATCHER_ID,
    createdAt,
    updatedAt: createdAt,
    deletedAt: null,
  };
}

async function login(userId, pin, terminalId) {
  return requestJson('POST', `${API_URL}/api/auth/login`, {
    tenantId: TENANT_ID,
    userId,
    pin,
    terminalId,
  });
}

async function main() {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
  try {
    await waitForHttp(`${API_URL}/health`, 'health de API');
    await waitForHttp(`${API_URL}/ready`, 'ready de API');
    await waitForHttp(`${WEB_URL}/`, 'web PWA');
    console.log('[e2e] API y web listas');

    // --- Web PWA servida por nginx + proxy /api ---
    const indexResponse = await fetch(`${WEB_URL}/`);
    assert.equal(indexResponse.status, 200);
    const indexHtml = await indexResponse.text();
    assert.match(indexHtml, /UrbanTi Control/);

    const swResponse = await fetch(`${WEB_URL}/sw.js`);
    assert.equal(swResponse.status, 200);
    assert.ok((await swResponse.text()).length > 0, 'sw.js no debe estar vacio');

    const proxiedHealth = await requestJson('GET', `${WEB_URL}/api/health`);
    assert.equal(proxiedHealth.status, 200);
    assert.equal(proxiedHealth.body.service, 'urbanti-api');
    console.log('[e2e] web PWA, service worker y proxy /api verificados');

    // --- Autenticacion ---
    const driverLogin = await login(DRIVER_USER_ID, DRIVER_PIN, 'CAJA-01');
    assert.equal(driverLogin.status, 403);
    assert.equal(driverLogin.body.code, 'FORBIDDEN_ROLE');
    console.log('[e2e] login DRIVER rechazado con 403');

    const dispatcherLogin = await login(DISPATCHER_ID, DISPATCHER_PIN, 'CAJA-01');
    assert.equal(dispatcherLogin.status, 200);
    const caja01Token = dispatcherLogin.body.accessToken;
    assert.equal(typeof caja01Token, 'string');
    assert.equal(dispatcherLogin.body.tokenType, 'Bearer');
    assert.equal(dispatcherLogin.body.lease.terminalId, 'CAJA-01');
    assert.equal(dispatcherLogin.body.user.id, DISPATCHER_ID);
    assert.ok(!('pinHash' in dispatcherLogin.body.user), 'la respuesta no debe incluir pinHash');
    assert.ok(!dispatcherLogin.text.includes(DISPATCHER_PIN), 'la respuesta no debe incluir el PIN');
    assert.ok(!dispatcherLogin.text.includes('pbkdf2'), 'la respuesta no debe incluir el hash');

    const caja02Login = await login(DISPATCHER_ID, DISPATCHER_PIN, 'CAJA-02');
    assert.equal(caja02Login.status, 200);
    const caja02Token = caja02Login.body.accessToken;

    const noToken = await requestJson('POST', `${API_URL}/api/sync/upload`, { tickets: [] });
    assert.equal(noToken.status, 401);
    assert.equal(noToken.body.code, 'AUTH_TOKEN_INVALID');
    console.log('[e2e] login PIN, token Bearer y rechazo 401 sin token verificados');

    // --- Refresh token rotativo, deteccion de reuso y logout ---
    const refreshLogin = await login(DISPATCHER_ID, DISPATCHER_PIN, 'CAJA-03');
    assert.equal(refreshLogin.status, 200);
    const refreshR1 = refreshLogin.body.refreshToken;
    assert.match(refreshR1, /^[A-Za-z0-9_-]{43}$/, 'refresh token opaco de 256 bits');
    assert.equal(refreshLogin.body.refreshExpiresInSeconds, 2_592_000);

    const rotation = await requestJson('POST', `${API_URL}/api/auth/refresh`, { refreshToken: refreshR1 });
    assert.equal(rotation.status, 200, JSON.stringify(rotation.body));
    const refreshR2 = rotation.body.refreshToken;
    assert.match(refreshR2, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(refreshR2, refreshR1);
    assert.equal(rotation.body.tokenType, 'Bearer');
    assert.equal(typeof rotation.body.accessToken, 'string');
    assert.ok(!('pinHash' in rotation.body.user), 'refresh no debe incluir pinHash');
    assert.ok(!rotation.text.includes(refreshR1), 'la rotacion no debe reenviar el token anterior');

    const reuse = await requestJson('POST', `${API_URL}/api/auth/refresh`, { refreshToken: refreshR1 });
    assert.equal(reuse.status, 401);
    assert.equal(reuse.body.code, 'REFRESH_TOKEN_REUSED');

    const revokedSuccessor = await requestJson('POST', `${API_URL}/api/auth/refresh`, { refreshToken: refreshR2 });
    assert.equal(revokedSuccessor.status, 401);
    assert.equal(revokedSuccessor.body.code, 'REFRESH_TOKEN_INVALID');

    const logoutLogin = await login(DISPATCHER_ID, DISPATCHER_PIN, 'CAJA-04');
    assert.equal(logoutLogin.status, 200);
    const logoutToken = logoutLogin.body.refreshToken;
    const logout = await requestJson('POST', `${API_URL}/api/auth/logout`, { refreshToken: logoutToken });
    assert.equal(logout.status, 204);
    const refreshAfterLogout = await requestJson('POST', `${API_URL}/api/auth/refresh`, {
      refreshToken: logoutToken,
    });
    assert.equal(refreshAfterLogout.status, 401);
    assert.equal(refreshAfterLogout.body.code, 'REFRESH_TOKEN_INVALID');
    console.log('[e2e] refresh rotativo, reuso con revocacion de familia y logout verificados');

    // --- Sync POS + conflicto con reserva online ---
    const nowIso = new Date().toISOString();
    const caja01Ticket = makePosTicket({
      id: '01900000-0000-7000-8000-000000000801',
      saleGroupId: '01900000-0000-7000-8000-000000000811',
      saleIdempotencyKey: 'e2e-caja01-sale-0001',
      folio: 'CAJA-01-FAC-E2E01',
      seatNumber: 1,
      terminalId: 'CAJA-01',
      createdAt: nowIso,
    });

    const firstUpload = await requestJson(
      'POST',
      `${API_URL}/api/sync/upload`,
      { tickets: [caja01Ticket] },
      caja01Token,
    );
    assert.equal(firstUpload.status, 200, JSON.stringify(firstUpload.body));
    assert.deepEqual(firstUpload.body.summary, { received: 1, applied: 1, replayed: 0 });
    assert.equal(firstUpload.body.results[0].seatNumber, 1);
    assert.equal(firstUpload.body.results[0].replayed, false);
    assert.deepEqual(firstUpload.body.results[0].resolutions, [
      {
        ticketId: ONLINE_TICKET_ID,
        resolution: 'REASSIGNED',
        previousSeatNumber: 1,
        newSeatNumber: 2,
        creditCents: 0,
      },
    ]);

    const replay = await requestJson(
      'POST',
      `${API_URL}/api/sync/upload`,
      { tickets: [caja01Ticket] },
      caja01Token,
    );
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body.summary, { received: 1, applied: 0, replayed: 1 });
    assert.equal(replay.body.results[0].replayed, true);
    assert.deepEqual(replay.body.results[0].resolutions, []);
    console.log('[e2e] upload POS, reasignacion online y replay idempotente verificados');

    // --- Aislamiento de tenant/terminal y conflicto fisico ---
    const wrongTerminal = await requestJson(
      'POST',
      `${API_URL}/api/sync/upload`,
      {
        tickets: [
          makePosTicket({
            id: '01900000-0000-7000-8000-000000000802',
            saleGroupId: '01900000-0000-7000-8000-000000000812',
            saleIdempotencyKey: 'e2e-caja02-sale-badterminal',
            folio: 'CAJA-02-FAC-BADTERM',
            seatNumber: 4,
            terminalId: 'CAJA-02',
            createdAt: nowIso,
          }),
        ],
      },
      caja01Token,
    );
    assert.equal(wrongTerminal.status, 400);
    assert.equal(wrongTerminal.body.code, 'VALIDATION_ERROR');

    const wrongTenantTicket = {
      ...makePosTicket({
        id: '01900000-0000-7000-8000-000000000803',
        saleGroupId: '01900000-0000-7000-8000-000000000813',
        saleIdempotencyKey: 'e2e-caja01-sale-badtenant',
        folio: 'CAJA-01-FAC-BADTENANT',
        seatNumber: 5,
        terminalId: 'CAJA-01',
        createdAt: nowIso,
      }),
      tenantId: '01900000-0000-7000-8000-000000009999',
    };
    const wrongTenant = await requestJson(
      'POST',
      `${API_URL}/api/sync/upload`,
      { tickets: [wrongTenantTicket] },
      caja01Token,
    );
    assert.equal(wrongTenant.status, 400);
    assert.equal(wrongTenant.body.code, 'VALIDATION_ERROR');

    const physicalConflict = await requestJson(
      'POST',
      `${API_URL}/api/sync/upload`,
      {
        tickets: [
          makePosTicket({
            id: '01900000-0000-7000-8000-000000000804',
            saleGroupId: '01900000-0000-7000-8000-000000000814',
            saleIdempotencyKey: 'e2e-caja02-sale-conflict',
            folio: 'CAJA-02-FAC-CONFLICT',
            seatNumber: 1,
            terminalId: 'CAJA-02',
            createdAt: nowIso,
          }),
        ],
      },
      caja02Token,
    );
    assert.equal(physicalConflict.status, 409);
    assert.equal(physicalConflict.body.code, 'PHYSICAL_TICKET_CONFLICT');

    const caja02Ticket = makePosTicket({
      id: '01900000-0000-7000-8000-000000000805',
      saleGroupId: '01900000-0000-7000-8000-000000000815',
      saleIdempotencyKey: 'e2e-caja02-sale-0001',
      folio: 'CAJA-02-FAC-E2E02',
      seatNumber: 3,
      terminalId: 'CAJA-02',
      createdAt: new Date().toISOString(),
    });
    const secondTerminal = await requestJson(
      'POST',
      `${API_URL}/api/sync/upload`,
      { tickets: [caja02Ticket] },
      caja02Token,
    );
    assert.equal(secondTerminal.status, 200);
    assert.equal(secondTerminal.body.results[0].seatNumber, 3);
    console.log('[e2e] aislamiento tenant/terminal y conflicto POS-POS 409 verificados');

    // --- Verificacion directa en PostgreSQL ---
    const ticketsResult = await pool.query(
      `SELECT id, seat_number, status, sale_channel, terminal_id, qr_token, folio
         FROM tickets
        WHERE tenant_id = $1
        ORDER BY seat_number`,
      [TENANT_ID],
    );
    assert.equal(ticketsResult.rows.length, 3, 'deben existir exactamente 3 boletos (1 online + 2 POS)');

    const online = ticketsResult.rows.find((row) => row.id === ONLINE_TICKET_ID);
    assert.ok(online, 'el boleto online debe existir');
    assert.equal(online.seat_number, 2);
    assert.equal(online.status, 'ACTIVE');
    assert.equal(online.sale_channel, 'WEB_PWA');
    assert.match(online.qr_token, /^URBT1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const qrPayload = JSON.parse(Buffer.from(online.qr_token.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(qrPayload.sn, 2, 'el QR reemitido debe apuntar al asiento 2');
    assert.equal(qrPayload.tk, ONLINE_TICKET_ID);
    assert.equal(qrPayload.tid, TENANT_ID);

    const posCaja01 = ticketsResult.rows.find((row) => row.folio === 'CAJA-01-FAC-E2E01');
    assert.ok(posCaja01);
    assert.equal(posCaja01.seat_number, 1);
    assert.equal(posCaja01.terminal_id, 'CAJA-01');
    assert.equal(posCaja01.sale_channel, 'POS_OFFLINE');

    const posCaja02 = ticketsResult.rows.find((row) => row.folio === 'CAJA-02-FAC-E2E02');
    assert.ok(posCaja02);
    assert.equal(posCaja02.seat_number, 3);
    assert.equal(posCaja02.terminal_id, 'CAJA-02');

    const auditResult = await pool.query(
      `SELECT actor_user_id, action, entity_type, entity_id, metadata_json
         FROM audit_logs
        WHERE tenant_id = $1
        ORDER BY id`,
      [TENANT_ID],
    );
    const reassignmentAudit = auditResult.rows.find((row) => row.action === 'sync.conflict_reassigned');
    assert.ok(reassignmentAudit, 'debe existir auditoria de reasignacion');
    assert.equal(reassignmentAudit.actor_user_id, DISPATCHER_ID);
    assert.equal(reassignmentAudit.entity_type, 'ticket');
    assert.equal(reassignmentAudit.entity_id, ONLINE_TICKET_ID);
    const auditMeta = JSON.parse(reassignmentAudit.metadata_json);
    assert.equal(auditMeta.physicalTicketId, caja01Ticket.id);
    assert.equal(auditMeta.previousSeatNumber, 1);
    assert.equal(auditMeta.newSeatNumber, 2);
    assert.equal(auditMeta.terminalId, 'CAJA-01');

    const loginAudits = auditResult.rows.filter(
      (row) => row.action === 'auth.pin_success' && row.actor_user_id === DISPATCHER_ID,
    );
    assert.ok(loginAudits.length >= 2, 'debe auditar los inicios de sesion de la API');
    assert.ok(
      !auditResult.rows.some((row) => row.action === 'auth.pin_success' && row.actor_user_id === DRIVER_USER_ID),
      'DRIVER no debe tener sesiones exitosas',
    );
    assert.ok(
      auditResult.rows.some((row) => row.action === 'auth.refresh_reuse_detected'),
      'debe auditar la deteccion de reuso de refresh token',
    );
    assert.ok(
      auditResult.rows.some((row) => row.action === 'auth.logout'),
      'debe auditar el logout',
    );
    const auditSerialized = JSON.stringify(auditResult.rows);
    for (const secretToken of [refreshR1, refreshR2, logoutToken, dispatcherLogin.body.refreshToken, caja02Login.body.refreshToken]) {
      assert.ok(!auditSerialized.includes(secretToken), 'audit_logs no debe contener refresh tokens en claro');
    }

    // --- Verificacion directa de refresh_tokens: solo hashes, familia revocada ---
    const refreshResult = await pool.query(
      `SELECT id, family_id, token_hash, rotated_at, revoked_at, revoked_reason, replaced_by_token_id
         FROM refresh_tokens
        WHERE tenant_id = $1
        ORDER BY id`,
      [TENANT_ID],
    );
    assert.equal(refreshResult.rows.length, 5, 'deben existir 5 filas de refresh_tokens (4 logins + 1 rotacion)');
    for (const row of refreshResult.rows) {
      assert.match(row.token_hash, /^[0-9a-f]{64}$/, 'solo se persiste el hash SHA-256');
    }
    const serializedRefreshRows = JSON.stringify(refreshResult.rows);
    for (const secretToken of [refreshR1, refreshR2, logoutToken, dispatcherLogin.body.refreshToken, caja02Login.body.refreshToken]) {
      assert.ok(!serializedRefreshRows.includes(secretToken), 'refresh_tokens no debe contener tokens en claro');
    }

    const rotatedRow = refreshResult.rows.find((row) => row.token_hash === sha256(refreshR1));
    assert.ok(rotatedRow, 'debe existir la fila del refresh token rotado');
    assert.equal(rotatedRow.revoked_reason, 'ROTATED');
    assert.ok(rotatedRow.rotated_at, 'rotated_at debe estar poblado');
    assert.ok(rotatedRow.replaced_by_token_id, 'debe apuntar al token sucesor');

    const reusedRow = refreshResult.rows.find((row) => row.token_hash === sha256(refreshR2));
    assert.ok(reusedRow, 'debe existir la fila del sucesor revocado');
    assert.equal(reusedRow.revoked_reason, 'REUSE_DETECTED');
    assert.ok(reusedRow.revoked_at, 'revoked_at debe estar poblado por deteccion de reuso');
    assert.equal(reusedRow.family_id, rotatedRow.family_id);

    const logoutRow = refreshResult.rows.find((row) => row.token_hash === sha256(logoutToken));
    assert.ok(logoutRow, 'debe existir la fila del token de logout');
    assert.equal(logoutRow.revoked_reason, 'LOGOUT');

    // Los refresh tokens de CAJA-01/CAJA-02 siguen activos para los uploads de sync.
    const activeRefreshRows = refreshResult.rows.filter((row) => row.token_hash === sha256(dispatcherLogin.body.refreshToken));
    assert.equal(activeRefreshRows.length, 1);
    assert.equal(activeRefreshRows[0].revoked_at, null);

    console.log('[e2e] PostgreSQL verificado: tickets, QR reemitido, refresh_tokens y audit_logs');

    // =========================================================================
    // Fase 2 / SPEC v1.1.0: claims PowerSync, migracion 0002, mutaciones sync,
    // refresh concurrente y escenario multi-sucursal.
    // Todas las aserciones previas (3 boletos y 5 refresh_tokens) ya se
    // ejecutaron intactas antes de esta seccion.
    // =========================================================================

    // --- Claims JWT para PowerSync y preparacion de replicacion logica ---
    const accessClaims = decodeJwtPayload(caja01Token);
    assert.equal(accessClaims.sub, DISPATCHER_ID);
    assert.equal(accessClaims.tid, TENANT_ID);
    assert.equal(accessClaims.tenant_id, TENANT_ID, 'PowerSync consume el claim tenant_id');
    assert.equal(accessClaims.role, 'DISPATCHER');
    assert.equal(accessClaims.terminalId, 'CAJA-01');
    assert.equal(accessClaims.iss, 'urbanti-api');
    assert.equal(accessClaims.aud, 'urbanti');
    assert.equal(typeof accessClaims.jti, 'string');
    assert.ok(Number.isInteger(accessClaims.exp) && accessClaims.exp > accessClaims.iat);

    const walLevel = await pool.query('SHOW wal_level');
    assert.equal(walLevel.rows[0].wal_level, 'logical');

    const publicationTables = await pool.query(
      `SELECT tablename
         FROM pg_publication_tables
        WHERE pubname = 'powersync' AND schemaname = 'public'
        ORDER BY tablename`,
    );
    assert.equal(publicationTables.rows.length, 13, 'la publicacion powersync debe cubrir 13 tablas');
    assert.deepEqual(
      publicationTables.rows.map((row) => row.tablename),
      [
        'audit_logs',
        'branches',
        'cash_shifts',
        'drivers',
        'route_fares',
        'route_stops',
        'routes',
        'tenants',
        'tickets',
        'trip_liquidations',
        'trips',
        'users',
        'vehicles',
      ],
    );

    const replicationRole = await pool.query(
      `SELECT rolcanlogin, rolreplication FROM pg_roles WHERE rolname = 'powersync_role'`,
    );
    assert.equal(replicationRole.rows.length, 1, 'debe existir el rol powersync_role');
    assert.equal(replicationRole.rows[0].rolcanlogin, true);
    assert.equal(replicationRole.rows[0].rolreplication, true);

    const schemaColumns = await pool.query(
      `SELECT table_name, column_name
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name IN ('branches','route_stops','tickets','cash_shifts','trip_liquidations','tenants')`,
    );
    const columnSet = new Set(schemaColumns.rows.map((row) => `${row.table_name}.${row.column_name}`));
    for (const expectedColumn of [
      'branches.last_seen_at',
      'route_stops.branch_id',
      'tickets.branch_id',
      'tickets.conflict_flag',
      'cash_shifts.branch_id',
      'cash_shifts.backup_exported',
      'trip_liquidations.branch_id',
      'tenants.sync_endpoint_url',
    ]) {
      assert.ok(columnSet.has(expectedColumn), `debe existir la columna ${expectedColumn} (SPEC v1.1.0)`);
    }

    const seededBranches = await pool.query(
      `SELECT id, code, is_main_hub, route_stop_id
         FROM branches
        WHERE tenant_id = $1 AND deleted_at IS NULL
        ORDER BY code`,
      [TENANT_ID],
    );
    assert.deepEqual(
      seededBranches.rows.map((row) => row.code),
      ['SUC-01', 'SUC-02', 'SUC-03', 'SUC-04', 'SUC-05'],
      'deben existir las 5 sucursales sembradas',
    );
    assert.equal(seededBranches.rows[0].is_main_hub, true, 'SUC-01 es la matriz');
    assert.equal(seededBranches.rows[0].route_stop_id, STOP_S0);
    console.log('[e2e] claims JWT, wal_level logical, publicacion powersync (13 tablas) y esquema v1.1.0 verificados');

    // --- Refresh concurrente: una rotacion gana, la otra dispara reuso y revoca la familia ---
    const concurrentLogin = await login(DISPATCHER_ID, DISPATCHER_PIN, 'CAJA-05');
    assert.equal(concurrentLogin.status, 200, JSON.stringify(concurrentLogin.body));
    const concurrentRefreshToken = concurrentLogin.body.refreshToken;
    const [concurrentA, concurrentB] = await Promise.all([
      requestJson('POST', `${API_URL}/api/auth/refresh`, { refreshToken: concurrentRefreshToken }),
      requestJson('POST', `${API_URL}/api/auth/refresh`, { refreshToken: concurrentRefreshToken }),
    ]);
    const concurrentWins = [concurrentA, concurrentB].filter((item) => item.status === 200);
    const concurrentLosses = [concurrentA, concurrentB].filter((item) => item.status !== 200);
    assert.equal(concurrentWins.length, 1, 'solo una rotacion concurrente debe ganar');
    assert.equal(concurrentLosses.length, 1, 'la otra rotacion concurrente debe fallar');
    assert.equal(concurrentLosses[0].status, 401);
    assert.equal(concurrentLosses[0].body.code, 'REFRESH_TOKEN_REUSED');
    const concurrentSuccessor = concurrentWins[0].body.refreshToken;
    assert.match(concurrentSuccessor, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(concurrentSuccessor, concurrentRefreshToken);

    const successorAfterConcurrentReuse = await requestJson('POST', `${API_URL}/api/auth/refresh`, {
      refreshToken: concurrentSuccessor,
    });
    assert.equal(successorAfterConcurrentReuse.status, 401);
    assert.equal(successorAfterConcurrentReuse.body.code, 'REFRESH_TOKEN_INVALID');

    const concurrentRefreshRows = await pool.query(
      `SELECT id, family_id, token_hash, revoked_reason, revoked_at
         FROM refresh_tokens
        WHERE tenant_id = $1 AND token_hash = ANY($2::text[])
        ORDER BY id`,
      [TENANT_ID, [sha256(concurrentRefreshToken), sha256(concurrentSuccessor)]],
    );
    assert.equal(concurrentRefreshRows.rows.length, 2);
    const concurrentOriginalRow = concurrentRefreshRows.rows.find(
      (row) => row.token_hash === sha256(concurrentRefreshToken),
    );
    const concurrentSuccessorRow = concurrentRefreshRows.rows.find(
      (row) => row.token_hash === sha256(concurrentSuccessor),
    );
    assert.ok(concurrentOriginalRow && concurrentSuccessorRow);
    assert.equal(concurrentOriginalRow.family_id, concurrentSuccessorRow.family_id);
    assert.equal(concurrentOriginalRow.revoked_reason, 'ROTATED');
    assert.equal(concurrentSuccessorRow.revoked_reason, 'REUSE_DETECTED');
    assert.ok(concurrentOriginalRow.revoked_at);
    assert.ok(concurrentSuccessorRow.revoked_at);
    console.log('[e2e] refresh concurrente: 1 rotacion, 1 REUSE_DETECTED y familia revocada');

    // --- Mutaciones sync: PUT alias, PATCH boarded, DELETE tombstone y conflictos ---
    const mutationCreatedAt = new Date().toISOString();
    const boardableTicket = makePosTicket({
      id: '01900000-0000-7000-8000-000000002001',
      saleGroupId: '01900000-0000-7000-8000-000000003001',
      saleIdempotencyKey: 'e2e-caja01-sale-mutboard',
      folio: 'CAJA-01-FAC-MUTB',
      seatNumber: 4,
      terminalId: 'CAJA-01',
      createdAt: mutationCreatedAt,
    });

    const putUpload = await requestJson(
      'PUT',
      `${API_URL}/api/sync/tickets`,
      { tickets: [boardableTicket] },
      caja01Token,
    );
    assert.equal(putUpload.status, 200, JSON.stringify(putUpload.body));
    assert.deepEqual(putUpload.body.summary, { received: 1, applied: 1, replayed: 0 });
    assert.equal(putUpload.body.results[0].status, 'ACTIVE');
    assert.equal(putUpload.body.results[0].seatNumber, 4);
    const boardableUpdatedAt = putUpload.body.results[0].updatedAt;
    assert.equal(boardableUpdatedAt, mutationCreatedAt);

    const putReplay = await requestJson(
      'PUT',
      `${API_URL}/api/sync/tickets`,
      { tickets: [boardableTicket] },
      caja01Token,
    );
    assert.equal(putReplay.status, 200);
    assert.deepEqual(putReplay.body.summary, { received: 1, applied: 0, replayed: 1 });

    const boardedAt = new Date(Date.parse(boardableUpdatedAt) + 1000).toISOString();

    const patchWrongTerminal = await requestJson(
      'PATCH',
      `${API_URL}/api/sync/tickets`,
      { mutations: [{ ticketId: boardableTicket.id, baseUpdatedAt: boardableUpdatedAt, boardedAt }] },
      caja02Token,
    );
    assert.equal(patchWrongTerminal.status, 403);
    assert.equal(patchWrongTerminal.body.code, 'SYNC_TERMINAL_MISMATCH');

    const patchStale = await requestJson(
      'PATCH',
      `${API_URL}/api/sync/tickets`,
      {
        mutations: [
          {
            ticketId: boardableTicket.id,
            baseUpdatedAt: '2020-01-01T00:00:00.000Z',
            boardedAt,
          },
        ],
      },
      caja01Token,
    );
    assert.equal(patchStale.status, 409);
    assert.equal(patchStale.body.code, 'SYNC_VERSION_CONFLICT');

    const patchOk = await requestJson(
      'PATCH',
      `${API_URL}/api/sync/tickets`,
      { mutations: [{ ticketId: boardableTicket.id, baseUpdatedAt: boardableUpdatedAt, boardedAt }] },
      caja01Token,
    );
    assert.equal(patchOk.status, 200, JSON.stringify(patchOk.body));
    assert.equal(patchOk.body.summary.received, 1);
    assert.equal(patchOk.body.summary.applied, 1);
    assert.equal(patchOk.body.summary.replayed, 0);
    const patchResult = patchOk.body.results[0];
    assert.equal(patchResult.status, 'BOARDED');
    assert.equal(patchResult.boardedAt, boardedAt);
    assert.equal(patchResult.deletedAt, null);
    assert.ok(
      Date.parse(patchResult.updatedAt) > Date.parse(boardableUpdatedAt),
      'updatedAt debe avanzar para control optimista',
    );

    const patchReplay = await requestJson(
      'PATCH',
      `${API_URL}/api/sync/tickets`,
      { mutations: [{ ticketId: boardableTicket.id, baseUpdatedAt: boardableUpdatedAt, boardedAt }] },
      caja01Token,
    );
    assert.equal(patchReplay.status, 200);
    assert.equal(patchReplay.body.summary.replayed, 1);
    assert.equal(patchReplay.body.summary.applied, 0);
    assert.equal(patchReplay.body.results[0].updatedAt, patchResult.updatedAt);

    const patchAlreadyBoarded = await requestJson(
      'PATCH',
      `${API_URL}/api/sync/tickets`,
      {
        mutations: [
          {
            ticketId: boardableTicket.id,
            baseUpdatedAt: patchResult.updatedAt,
            boardedAt: new Date(Date.parse(boardedAt) + 1000).toISOString(),
          },
        ],
      },
      caja01Token,
    );
    assert.equal(patchAlreadyBoarded.status, 409);
    assert.equal(patchAlreadyBoarded.body.code, 'TICKET_ALREADY_BOARDED');

    const deleteBoarded = await requestJson(
      'DELETE',
      `${API_URL}/api/sync/tickets`,
      { mutations: [{ ticketId: boardableTicket.id, baseUpdatedAt: patchResult.updatedAt }] },
      caja01Token,
    );
    assert.equal(deleteBoarded.status, 409);
    assert.equal(deleteBoarded.body.code, 'TICKET_ALREADY_BOARDED');

    const cancellableTicket = makePosTicket({
      id: '01900000-0000-7000-8000-000000002002',
      saleGroupId: '01900000-0000-7000-8000-000000003002',
      saleIdempotencyKey: 'e2e-caja01-sale-mutcancel',
      folio: 'CAJA-01-FAC-MUTC',
      seatNumber: 5,
      terminalId: 'CAJA-01',
      createdAt: new Date().toISOString(),
    });
    const uploadCancellable = await requestJson(
      'PUT',
      `${API_URL}/api/sync/tickets`,
      { tickets: [cancellableTicket] },
      caja01Token,
    );
    assert.equal(uploadCancellable.status, 200, JSON.stringify(uploadCancellable.body));
    assert.deepEqual(uploadCancellable.body.summary, { received: 1, applied: 1, replayed: 0 });
    const cancellableUpdatedAt = uploadCancellable.body.results[0].updatedAt;

    const deleteWrongTerminal = await requestJson(
      'DELETE',
      `${API_URL}/api/sync/tickets`,
      { mutations: [{ ticketId: cancellableTicket.id, baseUpdatedAt: cancellableUpdatedAt }] },
      caja02Token,
    );
    assert.equal(deleteWrongTerminal.status, 403);
    assert.equal(deleteWrongTerminal.body.code, 'SYNC_TERMINAL_MISMATCH');

    const deleteStale = await requestJson(
      'DELETE',
      `${API_URL}/api/sync/tickets`,
      {
        mutations: [
          {
            ticketId: cancellableTicket.id,
            baseUpdatedAt: '2020-01-01T00:00:00.000Z',
          },
        ],
      },
      caja01Token,
    );
    assert.equal(deleteStale.status, 409);
    assert.equal(deleteStale.body.code, 'SYNC_VERSION_CONFLICT');

    const deleteOk = await requestJson(
      'DELETE',
      `${API_URL}/api/sync/tickets`,
      { mutations: [{ ticketId: cancellableTicket.id, baseUpdatedAt: cancellableUpdatedAt }] },
      caja01Token,
    );
    assert.equal(deleteOk.status, 200, JSON.stringify(deleteOk.body));
    assert.equal(deleteOk.body.summary.applied, 1);
    assert.equal(deleteOk.body.summary.replayed, 0);
    const deleteResult = deleteOk.body.results[0];
    assert.equal(deleteResult.status, 'CANCELLED');
    assert.ok(deleteResult.deletedAt, 'DELETE debe crear un tombstone con deletedAt');
    assert.equal(deleteResult.boardedAt, null);
    assert.ok(Date.parse(deleteResult.updatedAt) > Date.parse(cancellableUpdatedAt));

    const deleteReplay = await requestJson(
      'DELETE',
      `${API_URL}/api/sync/tickets`,
      { mutations: [{ ticketId: cancellableTicket.id, baseUpdatedAt: cancellableUpdatedAt }] },
      caja01Token,
    );
    assert.equal(deleteReplay.status, 200);
    assert.equal(deleteReplay.body.summary.replayed, 1);
    assert.equal(deleteReplay.body.results[0].status, 'CANCELLED');
    assert.equal(deleteReplay.body.results[0].deletedAt, deleteResult.deletedAt);

    const patchCancelled = await requestJson(
      'PATCH',
      `${API_URL}/api/sync/tickets`,
      { mutations: [{ ticketId: cancellableTicket.id, baseUpdatedAt: deleteResult.updatedAt, boardedAt }] },
      caja01Token,
    );
    assert.equal(patchCancelled.status, 409);
    assert.equal(patchCancelled.body.code, 'TICKET_CANCELLED');

    const mutationRows = await pool.query(
      `SELECT id, status, boarded_at, deleted_at
         FROM tickets
        WHERE tenant_id = $1 AND id = ANY($2::text[])
        ORDER BY id`,
      [TENANT_ID, [boardableTicket.id, cancellableTicket.id]],
    );
    assert.equal(mutationRows.rows.length, 2);
    const boardedRow = mutationRows.rows.find((row) => row.id === boardableTicket.id);
    const tombstoneRow = mutationRows.rows.find((row) => row.id === cancellableTicket.id);
    assert.ok(boardedRow && tombstoneRow);
    assert.equal(boardedRow.status, 'BOARDED');
    assert.equal(boardedRow.boarded_at, boardedAt);
    assert.equal(boardedRow.deleted_at, null);
    assert.equal(tombstoneRow.status, 'CANCELLED');
    assert.ok(tombstoneRow.deleted_at, 'el tombstone no debe borrarse fisicamente');

    const mutationAudits = await pool.query(
      `SELECT action, entity_id, actor_user_id
         FROM audit_logs
        WHERE tenant_id = $1 AND action IN ('sync.ticket_boarded', 'sync.ticket_cancelled')`,
      [TENANT_ID],
    );
    assert.ok(
      mutationAudits.rows.some(
        (row) =>
          row.action === 'sync.ticket_boarded' &&
          row.entity_id === boardableTicket.id &&
          row.actor_user_id === DISPATCHER_ID,
      ),
      'debe auditar el abordaje sincronizado',
    );
    assert.ok(
      mutationAudits.rows.some(
        (row) =>
          row.action === 'sync.ticket_cancelled' &&
          row.entity_id === cancellableTicket.id &&
          row.actor_user_id === DISPATCHER_ID,
      ),
      'debe auditar la cancelacion sincronizada',
    );
    console.log('[e2e] PUT/PATCH/DELETE sync: boarded, tombstone, replay idempotente y conflictos 403/409 verificados');

    // --- Descarga incremental por keyset con tombstones ---
    const changesFirst = await requestJson(
      'GET',
      `${API_URL}/api/sync/changes?limit=2`,
      undefined,
      caja01Token,
    );
    assert.equal(changesFirst.status, 200, JSON.stringify(changesFirst.body));
    assert.equal(changesFirst.body.tickets.length, 2, 'la pagina debe respetar limit=2');
    assert.equal(changesFirst.body.hasMore, true);
    assert.ok(changesFirst.body.nextCursor);
    assert.deepEqual(
      {
        updatedAt: changesFirst.body.nextCursor.updatedAt,
        id: changesFirst.body.nextCursor.id,
      },
      {
        updatedAt: changesFirst.body.tickets.at(-1).updatedAt,
        id: changesFirst.body.tickets.at(-1).id,
      },
    );

    const collectedTickets = [...changesFirst.body.tickets];
    let changesCursor = changesFirst.body.nextCursor;
    let guard = 0;
    while (changesCursor && guard < 25) {
      guard += 1;
      const page = await requestJson(
        'GET',
        `${API_URL}/api/sync/changes?since=${encodeURIComponent(changesCursor.updatedAt)}&sinceId=${encodeURIComponent(changesCursor.id)}&limit=2`,
        undefined,
        caja01Token,
      );
      assert.equal(page.status, 200, JSON.stringify(page.body));
      for (const ticket of page.body.tickets) {
        const strictlyAfter =
          ticket.updatedAt > changesCursor.updatedAt ||
          (ticket.updatedAt === changesCursor.updatedAt && ticket.id > changesCursor.id);
        assert.ok(strictlyAfter, 'la paginacion keyset debe avanzar estrictamente');
        collectedTickets.push(ticket);
      }
      changesCursor = page.body.nextCursor;
      if (!page.body.hasMore) break;
    }

    const collectedIds = collectedTickets.map((ticket) => ticket.id);
    assert.equal(new Set(collectedIds).size, collectedIds.length, 'sin duplicados entre paginas');
    for (let index = 1; index < collectedTickets.length; index += 1) {
      const previous = collectedTickets[index - 1];
      const current = collectedTickets[index];
      assert.ok(
        previous.updatedAt < current.updatedAt ||
          (previous.updatedAt === current.updatedAt && previous.id < current.id),
        'el orden debe ser (updatedAt, id) ascendente',
      );
    }
    const totalTenantTickets = Number(
      (await pool.query('SELECT count(*)::int AS count FROM tickets WHERE tenant_id = $1', [TENANT_ID])).rows[0]
        .count,
    );
    assert.equal(collectedTickets.length, totalTenantTickets, 'todas las filas del tenant deben descargarse');
    const downloadedBoardable = collectedTickets.find((ticket) => ticket.id === boardableTicket.id);
    assert.ok(downloadedBoardable, 'changes debe incluir el boleto abordado');
    assert.equal(downloadedBoardable.status, 'BOARDED');
    assert.equal(downloadedBoardable.boardedAt, boardedAt);
    const downloadedTombstone = collectedTickets.find((ticket) => ticket.id === cancellableTicket.id);
    assert.ok(downloadedTombstone, 'changes debe incluir tombstones CANCELLED');
    assert.equal(downloadedTombstone.status, 'CANCELLED');
    assert.equal(downloadedTombstone.deletedAt, deleteResult.deletedAt);

    const incompleteChangesQuery = await requestJson(
      'GET',
      `${API_URL}/api/sync/changes?since=2030-01-01T00%3A00%3A00.000Z`,
      undefined,
      caja01Token,
    );
    assert.equal(incompleteChangesQuery.status, 400);
    assert.equal(incompleteChangesQuery.body.code, 'VALIDATION_ERROR');
    const unauthenticatedChanges = await requestJson('GET', `${API_URL}/api/sync/changes`);
    assert.equal(unauthenticatedChanges.status, 401);
    assert.equal(unauthenticatedChanges.body.code, 'AUTH_TOKEN_INVALID');
    console.log('[e2e] GET /api/sync/changes keyset verificado (tombstones incluidos, 400/401 negativos)');

    // --- Escenario multi-sucursal: 5 sucursales, 10 boletos y 8 asientos disponibles en s2->s3 ---
    const branchCodes = ['SUC-01', 'SUC-02', 'SUC-03', 'SUC-04', 'SUC-05'];
    const branchTokens = [];
    for (const branchCode of branchCodes) {
      const branchLogin = await login(DISPATCHER_ID, DISPATCHER_PIN, branchCode);
      assert.equal(branchLogin.status, 200, JSON.stringify(branchLogin.body));
      assert.equal(branchLogin.body.lease.terminalId, branchCode);
      assert.equal(decodeJwtPayload(branchLogin.body.accessToken).terminalId, branchCode);
      branchTokens.push(branchLogin.body.accessToken);
    }

    const branchTicketsByBranch = new Map(branchCodes.map((code) => [code, []]));
    const branchScenarioCreatedAt = new Date().toISOString();
    for (let seatNumber = 1; seatNumber <= 10; seatNumber += 1) {
      // Asientos 1-5 y 9-10: s0->s3. Asientos 6-8: s0->s2 (no bloquean s2->s3).
      const isIntermediateDestination = seatNumber >= 6 && seatNumber <= 8;
      let branchIndex;
      if (seatNumber <= 5) branchIndex = seatNumber - 1;
      else if (seatNumber <= 8) branchIndex = seatNumber - 6;
      else branchIndex = seatNumber - 6;
      const branchCode = branchCodes[branchIndex];
      // Rango 4xxx/5xxx propio: 2xxx/3xxx ya se usaron en las pruebas de mutaciones.
      const seatSuffix = String(4000 + seatNumber).padStart(12, '0');
      const ticket = {
        ...makePosTicket({
          id: `01900000-0000-7000-8000-${seatSuffix}`,
          saleGroupId: `01900000-0000-7000-8000-${String(5000 + seatNumber).padStart(12, '0')}`,
          saleIdempotencyKey: `e2e-branch-sale-${String(seatNumber).padStart(2, '0')}`,
          folio: `${branchCode}-FAC-S${String(seatNumber).padStart(2, '0')}`,
          seatNumber,
          terminalId: branchCode,
          createdAt: branchScenarioCreatedAt,
        }),
        tripId: TRIP_TOMORROW_ID,
        branchId: BRANCH_IDS[branchIndex],
        originStopId: STOP_S0,
        destinationStopId: isIntermediateDestination ? STOP_S2 : STOP_S3,
      };
      if (isIntermediateDestination) {
        ticket.priceCents = 4200;
        ticket.taxCents = 579;
      }
      branchTicketsByBranch.get(branchCode).push(ticket);
    }

    for (let branchIndex = 0; branchIndex < branchCodes.length; branchIndex += 1) {
      const branchCode = branchCodes[branchIndex];
      const tickets = branchTicketsByBranch.get(branchCode);
      assert.equal(tickets.length, 2, `${branchCode} debe vender 2 boletos`);
      const upload = await requestJson(
        'PUT',
        `${API_URL}/api/sync/tickets`,
        { tickets },
        branchTokens[branchIndex],
      );
      assert.equal(upload.status, 200, `${branchCode}: ${JSON.stringify(upload.body)}`);
      assert.deepEqual(upload.body.summary, { received: 2, applied: 2, replayed: 0 });
      assert.deepEqual(
        upload.body.results.map((result) => result.status),
        ['ACTIVE', 'ACTIVE'],
      );
    }

    const branchTripTickets = await pool.query(
      `SELECT id, seat_number, terminal_id, branch_id, origin_stop_id, destination_stop_id, status, deleted_at
         FROM tickets
        WHERE tenant_id = $1 AND trip_id = $2
        ORDER BY seat_number`,
      [TENANT_ID, TRIP_TOMORROW_ID],
    );
    assert.equal(branchTripTickets.rows.length, 10, 'deben existir 10 boletos del escenario multi-sucursal');
    assert.deepEqual(
      branchTripTickets.rows.map((row) => row.seat_number),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    const branchIdByCode = new Map(seededBranches.rows.map((row) => [row.code, row.id]));
    for (const row of branchTripTickets.rows) {
      assert.equal(row.status, 'ACTIVE');
      assert.equal(row.deleted_at, null);
      assert.ok(branchCodes.includes(row.terminal_id), 'cada boleto debe pertenecer a una sucursal valida');
      assert.equal(row.branch_id, branchIdByCode.get(row.terminal_id), 'branch_id debe corresponder a la sucursal');
      const expectedDestination = row.seat_number >= 6 && row.seat_number <= 8 ? STOP_S2 : STOP_S3;
      assert.equal(row.origin_stop_id, STOP_S0);
      assert.equal(row.destination_stop_id, expectedDestination);
    }

    const segmentAvailability = async (segmentStartOrder, segmentEndOrder) => {
      const occupied = await pool.query(
        `SELECT DISTINCT t.seat_number
           FROM tickets t
           JOIN route_stops origin_stop ON origin_stop.id = t.origin_stop_id
           JOIN route_stops destination_stop ON destination_stop.id = t.destination_stop_id
          WHERE t.tenant_id = $1
            AND t.trip_id = $2
            AND t.status = 'ACTIVE'
            AND t.deleted_at IS NULL
            AND GREATEST($3::int, origin_stop.stop_order) < LEAST($4::int, destination_stop.stop_order)
          ORDER BY t.seat_number`,
        [TENANT_ID, TRIP_TOMORROW_ID, segmentStartOrder, segmentEndOrder],
      );
      return occupied.rows.map((row) => row.seat_number);
    };

    const vehicleResult = await pool.query(
      `SELECT vehicles.total_seats
         FROM trips
         JOIN vehicles ON vehicles.id = trips.vehicle_id
        WHERE trips.id = $1 AND trips.tenant_id = $2`,
      [TRIP_TOMORROW_ID, TENANT_ID],
    );
    const totalSeats = vehicleResult.rows[0].total_seats;
    assert.equal(totalSeats, 15);

    const occupiedS2S3 = await segmentAvailability(2, 3);
    assert.deepEqual(
      occupiedS2S3,
      [1, 2, 3, 4, 5, 9, 10],
      'en s2->s3 solo bloquean los boletos cuyo tramo cruza s2->s3',
    );
    assert.equal(totalSeats - occupiedS2S3.length, 8, 'deben quedar 8 asientos disponibles en s2->s3');

    const occupiedS0S2 = await segmentAvailability(0, 2);
    assert.deepEqual(
      occupiedS0S2,
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      'en s0->s2 bloquean los boletos s0->s2 y tambien los s0->s3 por solapamiento de tramos',
    );
    assert.equal(totalSeats - occupiedS0S2.length, 5, 'en s0->s2 deben quedar 5 asientos disponibles');

    // Lectura final via API: los 10 boletos del viaje quedan replicables para las terminales.
    const finalSummary = await requestJson(
      'GET',
      `${API_URL}/api/sync/changes?limit=200`,
      undefined,
      caja01Token,
    );
    assert.equal(finalSummary.status, 200, JSON.stringify(finalSummary.body));
    const scenarioSeatsOnTrip = finalSummary.body.tickets
      .filter(
        (ticket) =>
          ticket.tripId === TRIP_TOMORROW_ID &&
          ticket.status === 'ACTIVE' &&
          ticket.deletedAt === null,
      )
      .map((ticket) => ticket.seatNumber)
      .sort((a, b) => a - b);
    assert.deepEqual(scenarioSeatsOnTrip, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    // --- POS-POS con marcas de tiempo distintas: gana el mas antiguo y el nuevo se reasigna ---
    const olderPosAt = new Date(Date.now() - 60_000).toISOString();
    const newerPosAt = new Date().toISOString();
    const olderPosTicket = {
      ...makePosTicket({
        id: '01900000-0000-7000-8000-000000006001',
        saleGroupId: '01900000-0000-7000-8000-000000006101',
        saleIdempotencyKey: 'e2e-pospos-sale-older',
        folio: 'SUC-03-FAC-PP01',
        seatNumber: 11,
        terminalId: 'SUC-03',
        createdAt: olderPosAt,
      }),
      tripId: TRIP_TOMORROW_ID,
      branchId: BRANCH_IDS[2],
      originStopId: STOP_S0,
      destinationStopId: STOP_S3,
    };
    const uploadOlderPos = await requestJson(
      'PUT',
      `${API_URL}/api/sync/tickets`,
      { tickets: [olderPosTicket] },
      branchTokens[2],
    );
    assert.equal(uploadOlderPos.status, 200, JSON.stringify(uploadOlderPos.body));
    assert.equal(uploadOlderPos.body.results[0].seatNumber, 11);

    const newerPosTicket = {
      ...makePosTicket({
        id: '01900000-0000-7000-8000-000000006002',
        saleGroupId: '01900000-0000-7000-8000-000000006102',
        saleIdempotencyKey: 'e2e-pospos-sale-newer',
        folio: 'SUC-04-FAC-PP02',
        seatNumber: 11,
        terminalId: 'SUC-04',
        createdAt: newerPosAt,
      }),
      tripId: TRIP_TOMORROW_ID,
      branchId: BRANCH_IDS[3],
      originStopId: STOP_S0,
      destinationStopId: STOP_S3,
    };
    const uploadNewerPos = await requestJson(
      'PUT',
      `${API_URL}/api/sync/tickets`,
      { tickets: [newerPosTicket] },
      branchTokens[3],
    );
    assert.equal(uploadNewerPos.status, 200, JSON.stringify(uploadNewerPos.body));
    assert.equal(uploadNewerPos.body.results[0].seatNumber, 12, 'el POS mas nuevo debe reasignarse');
    assert.deepEqual(uploadNewerPos.body.results[0].resolutions, [
      {
        ticketId: newerPosTicket.id,
        resolution: 'REASSIGNED',
        previousSeatNumber: 11,
        newSeatNumber: 12,
        creditCents: 0,
      },
    ]);

    const posPosRows = await pool.query(
      `SELECT id, seat_number, conflict_flag, qr_token
         FROM tickets
        WHERE tenant_id = $1 AND id = ANY($2::text[])
        ORDER BY id`,
      [TENANT_ID, [olderPosTicket.id, newerPosTicket.id]],
    );
    assert.equal(posPosRows.rows.length, 2);
    const olderPosRow = posPosRows.rows.find((row) => row.id === olderPosTicket.id);
    const newerPosRow = posPosRows.rows.find((row) => row.id === newerPosTicket.id);
    assert.ok(olderPosRow && newerPosRow);
    assert.equal(olderPosRow.seat_number, 11);
    assert.equal(olderPosRow.conflict_flag, true);
    assert.equal(newerPosRow.seat_number, 12);
    assert.equal(newerPosRow.conflict_flag, true);
    const reassignedQr = JSON.parse(Buffer.from(newerPosRow.qr_token.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(reassignedQr.sn, 12, 'el QR reemitido del POS reasignado debe apuntar al asiento 12');
    assert.equal(reassignedQr.tk, newerPosTicket.id);

    const posPosAudit = await pool.query(
      `SELECT action, entity_id, metadata_json
         FROM audit_logs
        WHERE tenant_id = $1 AND action = 'sync.conflict_reassigned' AND entity_id = $2`,
      [TENANT_ID, newerPosTicket.id],
    );
    assert.ok(posPosAudit.rows.length >= 1, 'debe auditar la reasignacion del POS mas nuevo');
    const posPosMeta = JSON.parse(posPosAudit.rows[0].metadata_json);
    assert.equal(posPosMeta.conflictingTicketId, olderPosTicket.id);
    assert.equal(posPosMeta.previousSeatNumber, 11);
    assert.equal(posPosMeta.newSeatNumber, 12);
    console.log('[e2e] conflicto POS-POS determinista verificado: gana el mas antiguo y el nuevo se reasigna');

    console.log(
      '[e2e] escenario multi-sucursal verificado: 5 sucursales, 10 boletos, 7 bloqueados y 8 disponibles en s2->s3',
    );
    console.log('[e2e] OK: pruebas end-to-end completadas');
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error('[e2e] FALLO:', error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
