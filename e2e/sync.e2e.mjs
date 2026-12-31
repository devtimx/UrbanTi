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
const STOP_S0 = '01900000-0000-7000-8000-000000000401';
const STOP_S3 = '01900000-0000-7000-8000-000000000404';
const ONLINE_TICKET_ID = '01900000-0000-7000-8000-000000000701';
const DISPATCHER_PIN = '135790';
const DRIVER_PIN = '112233';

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
    console.log('[e2e] OK: pruebas end-to-end completadas');
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error('[e2e] FALLO:', error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
