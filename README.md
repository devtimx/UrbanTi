# UrbanTi by DevTiMx

Plataforma de taquilla y operación **offline-first** para líneas de transporte en México. Este repositorio contiene la **Fase 1** completa (cimientos del monorepo, dominio compartido puro, taquilla POS offline con venta por tramos intermedios, impresión de boleto con QR y corte de caja, esquemas Drizzle SQLite/PostgreSQL, API base con Problem Details RFC 9457, shell Tauri v2 y reglas PowerSync Sync Streams edition 3) y avances de **Fase 2**: autenticación PIN offline con lease de autorización y bloqueo por intentos fallidos, terminal ID persistente, folios multi-terminal, **API con login PIN + JWT HS256 + refresh tokens opacos rotativos con hash y detección de reuso**, repositorios PostgreSQL con transacciones y `FOR UPDATE`, `POST /api/sync/upload` con resolución de conflictos POS y **Docker/E2E en contenedores**.

> Especificación fuente: [`SPEC-UrbanTi.md`](./SPEC-UrbanTi.md). Reglas de ingeniería: [`AGENTS.md`](./AGENTS.md). Ambos documentos son inmutables durante la implementación.

## Estructura

```
packages/shared-domain/     Dominio puro y portable (sin React, Tauri, SQLite ni HTTP)
  src/money.ts              Centavos enteros, IVA en basis points, redondeo half-up
  src/segment.ts            Solapamiento de tramos [i, j) vs [a, b): max(i,a) < min(j,b)
  src/fares.ts              Matriz de tarifas ADULT/CHILD/INAPAM/STUDENT
  src/scheduling.ts         FIXED_SCHEDULE vs FILL_CAPACITY y umbral de salida
  src/cash-shift.ts         Reportes X/Z, diferencia de arqueo, CSV
  src/liquidation.ts        Liquidación de viaje y comisión del chofer
  src/qr.ts                 Firma/verificación HMAC-SHA256 del token QR
  src/use-cases/            AuthenticateWithPin, Issue/Rotate/RevokeRefreshToken, SellTicket, Open/Close/GetCashShiftReport, DispatchTrip
  src/testing/in-memory.ts  Repositorios en memoria + reloj/IDs de prueba

apps/client-app/            React 19 + Vite + Tailwind v4 + TanStack Router/Query + Zustand
  src/features/auth/        Login obligatorio con PIN y teclado numérico
  src/features/pos/         Mapa de asientos, tarifas, cobro, atajos F1–F9, reimpresión
  src/features/cash-shift/  Apertura de turno, corte X/Z, arqueo, CSV, historial
  src/infra/                PBKDF2-SHA256, terminal ID, UUIDv7, QR HMAC, reloj
  src/store/                Sesión POS persistida con lease de 12 h
  src/db/                   Schema SQLite (14 tablas), migraciones, repositorios, seed
  src/db/drivers/           TauriSqlite, SqlJs (PWA) y NodeSqlite (solo tests)
  src/hardware/printer/     Encoder ESC/POS, formato 58/80 mm, adaptador Tauri y navegador
  src-tauri/                Shell Tauri v2 + comando Rust `print_escpos` (RAW al spooler)
  drizzle/                  Migración SQLite generada con drizzle-kit (inmutable)

apps/api-server/            Express 5 + PostgreSQL + Drizzle (espejo del schema SQLite)
  src/app.ts                `/health`, `/ready`, `/api/auth`, `/api/sync` y error boundary RFC 9457
  src/auth/                 JWT HS256 (`jose`) y middleware Bearer
  src/http/                 Problem Details RFC 9457, login/refresh/logout y upload de sync
  src/infra/                PBKDF2-SHA256 Node, firma QR HMAC, refresh tokens opacos, UUIDv7
  src/db/                   Schema PostgreSQL, repositorios Drizzle, UoW con `FOR UPDATE`, migrator y seed
  drizzle/                  Migración PostgreSQL generada con drizzle-kit (inmutable)

powersync/sync-rules.yaml   Sync Streams edition 3, multi-tenant por `auth.parameter('tenant_id')`
Dockerfile                  Targets multi-stage: `api`, `web` (nginx) y `e2e`
docker-compose.yml          PostgreSQL 16 + API + Web PWA + runner E2E (profile `e2e`)
e2e/sync.e2e.mjs            Prueba E2E real contra API, nginx, service worker y PostgreSQL
```

## Requisitos

- Node.js `>= 22.12` (probado con Node 24.19 y npm 11; Vitest 5 lo exige).
- Rust `>= 1.77.2` y las dependencias de [Tauri v2](https://v2.tauri.app/start/prerequisites/) solo si se compila la app de escritorio.
- PostgreSQL 16+ solo para la API en ejecución real (los tests unitarios no requieren base de datos).
- Docker con Compose v2 solo para las pruebas E2E en contenedores.

## Comandos

```bash
npm install

# Desarrollo web / PWA
npm run dev                 # Vite en http://localhost:5173
npm run dev:api             # API Express en http://127.0.0.1:3000

# Escritorio Tauri (requiere toolchain Rust + WebView2)
npm run tauri -w @urbanti/client-app -- dev
npm run tauri -w @urbanti/client-app -- build

# Calidad
npm run typecheck           # shared-domain + client-app + api-server
npm test                    # 170 tests: 86 dominio + 26 cliente + 58 API
npm run build               # build PWA/cliente + bundles API/migrate/seed

# Base de datos (drizzle-kit; nunca editar migraciones ya liberadas)
npm run db:generate:sqlite -w @urbanti/client-app
npm run db:generate:pg -w @urbanti/api-server
npm run db:migrate -w @urbanti/api-server   # aplica migraciones PostgreSQL
npm run db:seed -w @urbanti/api-server      # seed demo idempotente (tenant + ticket online)

# Contenedores (E2E real)
npm run docker:e2e          # down -v + build + up --profile e2e (aborta al terminar e2e)
npm run docker:down         # detiene y borra el volumen de PostgreSQL
```

Variables de la API (ver `apps/api-server/.env.example`): `NODE_ENV`, `HOST` (default `127.0.0.1`), `PORT` (default `3000`), `DATABASE_URL` (`postgres://…`, obligatoria en producción), `JWT_SECRET` y `QR_SIGNING_SECRET` (mínimo 32 caracteres, obligatorias cuando `DATABASE_URL` está configurada), `JWT_ISSUER` (`urbanti-api`), `JWT_AUDIENCE` (`urbanti`), `ACCESS_TOKEN_TTL_SECONDS` (60–43200, default 3600) y `REFRESH_TOKEN_TTL_SECONDS` (300–7776000, default 2592000 = 30 días). La configuración se valida con Zod y falla al arrancar sin exponer credenciales ni secretos.

## Docker y pruebas end-to-end

`docker-compose.yml` levanta el stack completo para pruebas reales:

- `postgres`: PostgreSQL 16 con healthcheck `pg_isready` y volumen `urbanti_pgdata`.
- `api`: imagen multi-stage `api` (Node 24 slim, usuario `node`); al arrancar ejecuta migraciones Drizzle, seed demo idempotente y Express en `0.0.0.0:3000`.
- `web`: nginx con el build PWA (`index.html`, `sw.js`, manifest y assets) y proxy `/api/*` hacia `api`; publica `${WEB_PORT:-8080}` en el host.
- `e2e` (profile `e2e`): ejecuta `e2e/sync.e2e.mjs` y termina con código 0/1.

```bash
npm run docker:e2e
```

La prueba E2E valida: `/health` y `/ready`, PWA servida por nginx, `sw.js`, proxy `/api`, login `DRIVER` rechazado (403), login `DISPATCHER` con PIN que devuelve bearer y refresh token sin `pinHash`/PIN, `401` sin token, rotación de refresh token, detección de reuso con revocación de toda la familia (`401 REFRESH_TOKEN_REUSED`), logout (`204`) y rechazo posterior del refresh, upload `POS_OFFLINE` del asiento 1 que reasigna el boleto online `WEB-000001` al asiento 2 y reemite su QR firmado, replay idempotente, rechazo `400` por `tenantId`/`terminalId` distintos al token, conflicto POS–POS `409 PHYSICAL_TICKET_CONFLICT`, upload desde `CAJA-02` y verificación directa en PostgreSQL de `tickets`, `audit_logs` (`sync.conflict_reassigned`, `auth.pin_success`, `auth.refresh_reuse_detected`, `auth.logout`), `refresh_tokens` (solo hashes SHA-256, familia revocada) y del payload del QR reemitido. Los secretos del compose tienen defaults solo para pruebas locales; cámbialos con `JWT_SECRET`, `QR_SIGNING_SECRET` y `POSTGRES_PASSWORD`.

## Autenticación offline y terminal

- La aplicación exige **login con PIN** antes de operar. Cada instalación recibe un `terminalId` persistente (`CAJA-XXXX`, o `CAJA-01` si el almacenamiento no está disponible) y lo muestra en la pantalla de acceso y en la barra superior.
- Los PIN se validan localmente con **PBKDF2-SHA256** (600 000 iteraciones, salt aleatorio de 16 bytes, hash de 32 bytes, comparación en tiempo constante). El dominio solo conoce el puerto `PinHasher`; nunca recibe ni registra el PIN ni el hash.
- Tras **5 intentos fallidos consecutivos en una ventana deslizante de 5 minutos** el usuario queda bloqueado temporalmente (`AUTH_LOCKED`, HTTP 429). El estado se deriva de `audit_logs` (`auth.pin_failed` / `auth.pin_success`), por lo que sobrevive reinicios; un login exitoso reinicia el contador y los bloqueos están aislados por usuario. También se aplican rate limit y validación de rol (`OWNER` / `DISPATCHER`), usuario activo y `tenant_id`.
- Un login exitoso otorga un **lease de autorización offline de 12 horas** que se persiste en `localStorage` (`urbanti.session.v2`) sin `pinHash`. Al expirar, la sesión se descarta y se vuelve a pedir PIN; el botón **Salir** limpia la sesión y la caché de consultas.
- **PINs demo del seed** (solo para desarrollo; deben reemplazarse en producción): propietario `246810`, taquilla `135790`, chofer `112233` (el chofer no puede iniciar sesión POS).

## Flujo offline de taquilla

1. **Inicio de sesión** con operador y PIN (ver sección anterior).
2. **Apertura de turno** obligatoria antes de vender (`/corte`): fondo inicial en MXN; el operador y el `terminalId` provienen de la sesión autenticada.
3. **Venta POS** (`/pos`):
   - Selección de fecha (Hoy/Mañana) y corrida; origen/destino habilitados solo si la ruta permite tramos intermedios.
   - Ocupación calculada por **solapamiento de intervalos** contra boletos activos del viaje; se permiten tramos adyacentes `[P0, P1)` y `[P1, P2)`.
   - Tarifas `ADULT`, `CHILD`, `INAPAM`, `STUDENT`; precios e IVA en centavos enteros.
   - Cobro en efectivo, tarjeta o transferencia (efectivo calcula cambio y botón de pago exacto).
   - Atajos: `F1` nombre, `F2` tarifa, `F3` método de pago, `F4` pago exacto, `F9` cobrar, `Esc` limpiar.
   - Cada venta usa una clave de idempotencia que rota con cada cambio del carrito; reintentos no duplican boletos.
4. **Boleto**: folio con scope por terminal/canal `URB-<scope>-<año>-<secuencia>` (p. ej. `URB-CAJA-01-2030-000001` en POS offline; `URB-WEB-…` o `URB-APP-…` en canales online). Cada terminal mantiene su propio contador para que ventas offline de terminales distintas no colisionen al sincronizar. Token QR firmado con HMAC-SHA256 (secreto local en `localStorage`, Fase 1), leyendas LFPDPPP y seguro de viajero en el formato de impresión.
5. **Impresión**:
   - Escritorio Tauri con impresora configurada (nombre del spooler en Windows; dispositivo `/dev/…` en Unix): bytes RAW ESC/POS 58 mm (32 columnas) u 80 mm (48 columnas), QR nativo `GS ( k` y corte `GS V 65 3`.
   - Sin impresora configurada o en PWA: fallback del navegador con recibo en iframe de 58/76 mm y QR como imagen.
6. **Corte de caja** (`/corte`): reporte X (parcial) y Z (cierre con arqueo, diferencia y notas), desglose por método, tabla de boletos, exportación CSV, impresión del corte e historial. Un turno cerrado bloquea nuevas ventas.

### Resolución de conflictos de sincronización (dominio)

- `resolvePosSyncConflict` (dominio puro) implementa la **prioridad de taquilla física**: el boleto `POS_OFFLINE` entrante conserva su asiento y los boletos online activos que se solapan en el mismo tramo se reasignan al asiento libre más bajo de la misma corrida, respetando la ocupación por tramos intermedios y un orden determinista (más antiguo primero).
- Si no hay asiento libre, el boleto online pasa a `REQUIRES_REASSIGNMENT` con recomendación de crédito/reembolso por el precio pagado (`creditCents`). Dos boletos `POS_OFFLINE` que se solapan en el mismo asiento y tramo no se sobrevenden en silencio: se reporta `PHYSICAL_TICKET_CONFLICT` (HTTP 409).
- `ReconcileSyncedPosTicketUseCase` valida al actor y tenant, es idempotente por `ticket.id` (replay no duplica), actualiza el boleto online reasignado, **reemite su QR** con el nuevo asiento, registra auditoría (`sync.conflict_reassigned` / `sync.conflict_requires_reassignment`) y emite `ticket.conflict_resolved` tras el commit. El endpoint `POST /api/sync/upload` ya está conectado a esta autenticación (Bearer JWT) y a los repositorios PostgreSQL transaccionales.

### Contrato IPC de impresión

`invoke('print_escpos', { printerName: string | null, data: number[] })` → `Result<(), string>`.

El comando Rust valida el payload antes de tocar el sistema: no vacío, `<= 64 KiB`, nombre sin caracteres de control y `<= 220` bytes; en Unix solo acepta dispositivos de carácter bajo `/dev/` (rechaza `..` y archivos regulares). Los errores regresan mensajes genéricos con código del spooler, sin rutas ni trazas. El permiso `allow-print-escpos` se genera desde `build.rs` y se concede explícitamente en `src-tauri/capabilities/default.json` junto con `core:default`, `sql:default` y `sql:allow-execute` (mínimo privilegio).

## API

- `GET /health` → liveness sanitizado (`status`, `service`, `version`, `timestamp`).
- `GET /ready` → `200` si `SELECT 1` funciona; `503` Problem Details si no hay base o falla (sin filtrar credenciales ni detalles internos).
- `POST /api/auth/login` → `{ tenantId, userId, pin, terminalId }` (Zod estricto). Ejecuta `AuthenticateWithPinUseCase` (rol `OWNER`/`DISPATCHER`, usuario activo, bloqueo por 5 fallos en 5 min derivado de `audit_logs`) y responde `200` con `accessToken` JWT HS256 (`sub`, `tid`, `role`, `terminalId`, `jti`, `iat`, `exp`), `tokenType: "Bearer"`, `expiresInSeconds`, `accessTokenExpiresAt`, `refreshToken` opaco (32 bytes aleatorios base64url), `refreshExpiresInSeconds`, `refreshTokenExpiresAt`, `lease` (12 h) y `user` sin `pinHash`. Errores: `401 INVALID_PIN`, `403 FORBIDDEN_ROLE`, `404 USER_NOT_FOUND`, `429 AUTH_LOCKED` (con `details.retryAfterSeconds`).
- `POST /api/auth/refresh` → `{ refreshToken }` (Zod estricto). Hashea el token con SHA-256 y dentro de una transacción bloquea la fila (`SELECT ... FOR UPDATE` en PostgreSQL) para rotarla atómicamente: la fila anterior queda `ROTATED` con `replaced_by_token_id`, se inserta un nuevo refresh token de la misma familia (solo hash) y se responde `200` con nuevo `accessToken`, nuevo `refreshToken`, expiraciones y `user` sin `pinHash`. Si se presenta un token ya rotado se trata como **reuso**: se revoca toda la familia activa (`REUSE_DETECTED`), se audita `auth.refresh_reuse_detected` y se responde `401 REFRESH_TOKEN_REUSED` (el commit conserva la revocación). Tokens desconocidos/revocados → `401 REFRESH_TOKEN_INVALID`; expirados → `401 REFRESH_TOKEN_EXPIRED` con revocación `TOKEN_EXPIRED`. En cada refresh se revalida que el usuario siga activo y con rol permitido; si no, se revoca la familia (`USER_DENIED`), se audita `auth.refresh_denied` y se responde `403/404` (`USER_INACTIVE`, `FORBIDDEN_ROLE`, `USER_NOT_FOUND`). Formato inválido → `400 VALIDATION_ERROR`.
- `POST /api/auth/logout` → `{ refreshToken }`. Revoca toda la familia (desde cualquier token de la misma, incluso uno ya rotado) con motivo `LOGOUT`, audita `auth.logout` y responde `204`. Tokens desconocidos son no-op idempotente para no filtrar validez.
- `POST /api/sync/upload` → requiere `Authorization: Bearer <token>` (401 `AUTH_TOKEN_INVALID` con `WWW-Authenticate` si falta o es inválido/expirado) y body `{ tickets: SyncedPosTicket[] }` (1–25, `.strict()`, sin `tenantId`/`actor`/`terminalId` de nivel superior). El tenant, actor y terminal salen **solo** de los claims firmados; cada ticket debe coincidir con ellos. Procesa secuencialmente con `ReconcileSyncedPosTicketUseCase` (transacción por ticket, `trips ... FOR UPDATE` para serializar subidas concurrentes del mismo viaje en PostgreSQL, rol `OWNER`/`DISPATCHER` revalidado en el caso de uso). Responde `200` con `results[]` (`index`, `ticketId`, `folio`, `replayed`, `status`, `seatNumber`, `resolutions[]`) y `summary { received, applied, replayed }`. Un fallo en un ítem devuelve Problem Details y deja confirmados los ítems anteriores; el reintento del lote completo es idempotente por `ticket.id`.
- Cualquier ruta desconocida → `404` `application/problem+json` con `type`, `title`, `status`, `detail`, `code`, `instance`, `requestId`.
- Errores `DomainError` → status mapeado por `httpStatusForErrorCode` y `code` estable; `ZodError` → `400 VALIDATION_ERROR` con `errors[]`; JSON inválido → `400 INVALID_JSON`; cuerpo `> 100kb` → `413 PAYLOAD_TOO_LARGE`; errores inesperados → `500 INTERNAL_ERROR` genérico (el detalle solo se registra en el servidor).
- Cabeceras: `X-Request-Id` (acepta uno válido del cliente o genera UUID), `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Cross-Origin-Resource-Policy`, `CSP` restrictivo y `Cache-Control: no-store`; `x-powered-by` deshabilitado.
- Con `DATABASE_URL` + secretos configurados, el servidor monta los endpoints `/api/*`; sin base solo expone `/health` y `/ready` (los tests de API usan casos de uso con repositorios en memoria).

## PowerSync (`powersync/sync-rules.yaml`)

- **Sync Streams `edition: 3`** con `auto_subscribe: true` (los `bucket_definitions` legacy están deprecados).
- Todo stream filtra por el claim firmado `auth.parameter('tenant_id')`; nunca se usan `subscription.parameter` ni `connection.parameter` para aislar tenants.
- Tablas sincronizadas: `tenants`, `users`, `routes`, `route_stops`, `route_fares`, `vehicles`, `drivers`, `trips`, `cash_shifts`, `tickets`, `trip_liquidations`, `audit_logs`.
- **`counters` no se sincroniza**: cada terminal o canal online tiene su propio contador de folios (`URB-<terminal>-<año>-<secuencia>` / `URB-WEB-…` / `URB-APP-…`), de modo que las ventas offline concurrentes nunca colisionan. Compartir contadores mutables sin conexión duplicaría o saltaría folios; la autoridad central de folios queda para cuando se conecte el upload/sync.
- **`seat_locks` no se sincroniza** como tabla permanente; solo se reciben `tickets` confirmados y los bloqueos activos se consultan en línea. Un lock jamás se materializa como boleto hasta confirmar pago.
- **`refresh_tokens` no se sincroniza**: son credenciales de sesión en la nube (solo hashes SHA-256) y viven exclusivamente en PostgreSQL; los terminales conservan su lease offline de 12 h y llaman a `/api/auth/*` directamente. La tabla existe también en SQLite solo como espejo de paridad de esquema, sin datos ni stream de PowerSync.

## Decisiones y desviaciones documentadas

- **`READY_TO_DEPART`**: `SPEC-UrbanTi.md` (4.1) menciona este estado, pero el enum aprobado de `trips.status` no lo incluye. Se resolvió con el estado `BOARDING` más el predicado de dominio `isReadyToDepart(trip, minPassengers)`, sin alterar el enum. Ver `SPEC-UrbanTi.md` y `packages/shared-domain/src/scheduling.ts`.
- **Extensiones de esquema** para soportar requisitos de `AGENTS.md`: tablas `users`, `counters`, `audit_logs`, `refresh_tokens` (solo nube, hash SHA-256, no sincronizada); columnas `tickets.sale_group_id`, `sale_idempotency_key`, `cash_shift_id`, `tax_rate_bps`, `tax_cents`, `status`, `terminal_id`, `created_by_user_id`; `routes.min_passengers_to_depart`, `fixed_schedule_cutoff_minutes`, `driver_commission_bps`; `trips.departed_at`, `arrived_at`; `trip_liquidations.commission_rate_bps`.
- **PIN y sesiones**: el cliente usa PBKDF2-SHA256 con WebCrypto y la API Node usa PBKDF2-SHA256 (`node:crypto`, 600 000 iteraciones por defecto) byte a byte compatible con los hashes del seed offline. El lease offline es local de 12 h; la API emite access tokens JWT HS256 firmados con `jose` (TTL configurable 60–43200 s) y valida la firma, issuer, audience y expiración. Los refresh tokens son opacos (32 bytes aleatorios base64url), se persisten solo como SHA-256, rotan atómicamente con bloqueo de fila (`FOR UPDATE`), detectan reuso revocando la familia completa y se revocan en logout o si el usuario deja de estar activo/autorizado; nunca aparecen en `audit_logs` ni en respuestas de error.
- **Dependencias y vulnerabilidades**: versiones actualizadas y verificadas con Context7: `typescript@^7.1.2` (compilador nativo; se eliminó `baseUrl` de `apps/client-app/tsconfig.json` por ser opción removida en TS 7), `vite@^8.4.6`, `@vitejs/plugin-react@^6.4.0`, `vitest@5.1.2`, `express@^5.3.0`, `pg@^8.23.1`, `jose@^6.3.1`, `esbuild@^0.28.2`, `tsx@^4.23.18`, `@types/node@^26.6.12`. Los `overrides` raíz (`@esbuild-kit/core-utils.esbuild = ^0.28.2`, `workbox-build.glob = ^15.0.20`) requieren `package-lock.json` regenerado y dejan `npm audit` en **0 vulnerabilidades (0/0/0/0/0)**. `npm ls` puede reportar `invalid` por esos overrides fuera de rango, pero typecheck, tests, build, drizzle-kit y el build Docker funcionan.
- **Secretos QR**: el cliente Fase 1 usa un secreto HMAC local por dispositivo (`urbanti.qr.secret.v1`); la API firma los QR reemitidos con `QR_SIGNING_SECRET` (mínimo 32 caracteres). El aprovisionamiento por tenant/terminal desde el backend queda pendiente.
- **Seed PostgreSQL**: replica los IDs demo del seed SQLite e inserta un boleto online `WEB_PWA` pagado (`WEB-000001`, asiento 1) para probar la reasignación por prioridad POS. Es idempotente por `tenant_id` demo.
- **Impresión**: el adaptador ESC/POS nativo se validó con `cargo check` y pruebas unitarias Rust (`cargo test --lib`), pero no se probó con una impresora térmica física.
- **Migraciones SQLite**: `apps/client-app/drizzle/0000_sturdy_bloodscream.sql` y `0001_smiling_brother_voodoo.sql`; **migraciones PostgreSQL**: `apps/api-server/drizzle/0000_dazzling_marvex.sql` y `0001_shallow_zzzax.sql`. Todas generadas con drizzle-kit (inmutables) y verificadas por el test de paridad de esquemas.

## Estado actual

**Fase 1 completada:** dominio puro y casos de uso, persistencia SQLite offline (Tauri/Sql.js/Node), POS con mapa de asientos y tramos intermedios, impresión ESC/POS con fallback, corte X/Z con CSV, shell Tauri v2 con comando de impresión validado, API base con Problem Details, schema PostgreSQL espejo y reglas PowerSync.

**Fase 2 en curso (completado en esta iteración):** autenticación PIN offline con PBKDF2-SHA256, auditoría sin secretos, lockout por intentos fallidos (`INVALID_PIN` / `AUTH_LOCKED`), lease de 12 h, terminal ID persistente por instalación, folios multi-terminal/canal, UUIDv7 monotónico y resolución de conflictos de sincronización con prioridad de taquilla física (reasignación automática, reemisión de QR, crédito recomendado, auditoría y eventos de dominio). Además en la API: `POST /api/auth/login` con PIN y JWT HS256 (`jose`), **refresh tokens opacos rotativos con hash SHA-256, detección de reuso con revocación de familia y logout**, middleware Bearer, `POST /api/sync/upload` transaccional e idempotente, repositorios PostgreSQL completos con `FOR UPDATE` en viajes y refresh tokens, migrator/seed PostgreSQL, y stack Docker (`Dockerfile` multi-stage + `docker-compose.yml` + nginx + prueba E2E real).

**Pendiente de Fase 2:** PowerSync runtime en cliente (`.web`/`.react`/`.node`) y su connector contra la API, bloqueos efímeros `seat_locks` en línea, secretos QR provisionados por tenant/terminal, pasarelas Mercado Pago/Conekta y webhooks idempotentes, CFDI 4.0, validador QR móvil y pruebas en impresora térmica física + ejecución Tauri real.
