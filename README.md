# UrbanTi by DevTiMx

Plataforma de taquilla y operación **offline-first** para líneas de transporte en México. Este repositorio contiene la **Fase 1** completa (cimientos del monorepo, dominio compartido puro, taquilla POS offline con venta por tramos intermedios, impresión de boleto con QR y corte de caja, esquemas Drizzle SQLite/PostgreSQL, API base con Problem Details RFC 9457, shell Tauri v2 y reglas PowerSync Sync Streams edition 3) y la **Fase 2** integrada sobre la especificación **v1.1.0**: autenticación PIN offline con lease de autorización y bloqueo por intentos fallidos, terminal ID persistente, folios multi-terminal, **API con login PIN + JWT HS256 + refresh tokens opacos rotativos con hash y detección de reuso**, repositorios PostgreSQL con transacciones, `FOR UPDATE` y reintentos ante errores transitorios, **sincronización offline-first** (`SyncEngine`, sesión nube con refresh single-flight, subida `POST`/`PUT /api/sync/tickets`, mutaciones `PATCH`/`DELETE` con control optimista y descarga incremental por keyset), **soporte multi-sucursal** (`branches`, `branch_id`, endpoint por tenant/DDNS y monitor de sincronización por sucursal), **respaldos portátiles `.urbanti-backup`** (`VACUUM INTO` + SHA-256 + restore con PIN `OWNER` + punto de restauración + `PRAGMA integrity_check`), respaldo automático tras corte Z, **PowerSync self-hosted/Cloud** (replicación lógica, publicación de 13 tablas y servicio configurado) y **Docker/E2E en contenedores**.

> Especificación fuente: [`SPEC-UrbanTi.md`](./SPEC-UrbanTi.md). Reglas de ingeniería: [`AGENTS.md`](./AGENTS.md). Ambos documentos son inmutables durante la implementación.

## Estructura

```
packages/shared-domain/     Dominio puro y portable (sin React, Tauri, SQLite ni HTTP)
  src/money.ts              Centavos enteros, IVA en basis points, redondeo half-up
  src/segment.ts            Solapamiento de tramos [i, j) vs [a, b): max(i,a) < min(j,b)
  src/fares.ts              Matriz de tarifas ADULT/CHILD/INAPAM/STUDENT
  src/scheduling.ts         FIXED_SCHEDULE vs FILL_CAPACITY y umbral de salida
  src/cash-shift.ts         Reportes X/Z, diferencia de arqueo, CSV, marca `backup_exported`
  src/liquidation.ts        Liquidación de viaje y comisión del chofer
  src/qr.ts                 Firma/verificación HMAC-SHA256 del token QR
  src/use-cases/            AuthenticateWithPin, Issue/Rotate/RevokeRefreshToken, SellTicket, Open/Close/GetCashShiftReport, MarkCashShiftBackup, DispatchTrip, ReconcileSyncedPosTicket, Patch/Delete/ListChanges
  src/testing/in-memory.ts  Repositorios en memoria + reloj/IDs de prueba

apps/client-app/            React 19 + Vite + Tailwind v4 + TanStack Router/Query + Zustand
  src/features/auth/        Login obligatorio con PIN y teclado numérico
  src/features/pos/         Mapa de asientos, tarifas, cobro, atajos F1–F9, reimpresión
  src/features/cash-shift/  Apertura de turno, corte X/Z, arqueo, CSV, historial, respaldo Z
  src/features/sync/        Monitor de sincronización, conflictos recientes y banner de sesión nube
  src/features/backup/      Página Respaldos (`/backup`): crear, guardar y restaurar con PIN OWNER
  src/infra/                PBKDF2-SHA256, terminal ID, UUIDv7, QR HMAC, reloj
  src/store/                Sesión POS persistida con lease de 12 h y estado UI de sync
  src/db/                   Schema SQLite (15 tablas), migraciones, repositorios, seed multi-sucursal
  src/db/drivers/           TauriSqlite, SqlJs (PWA) y NodeSqlite (solo tests) con snapshot/restore
  src/sync/                 SyncApiClient, CloudSessionManager (refresh single-flight) y SyncEngine
  src/backup/               Formato `.urbanti-backup`, validador SQLite, BackupService, restore points y auto-respaldo Z
  src/hardware/printer/     Encoder ESC/POS, formato 58/80 mm, adaptador Tauri y navegador
  src-tauri/                Shell Tauri v2 + `print_escpos` y comandos de snapshot/restore (`backup.rs`)
  drizzle/                  Migraciones SQLite generadas con drizzle-kit (0000–0002, inmutables)

apps/api-server/            Express 5 + PostgreSQL + Drizzle (espejo del schema SQLite)
  src/app.ts                `/health`, `/ready`, `/api/auth`, `/api/sync` y error boundary RFC 9457
  src/auth/                 JWT HS256 (`jose`) con claims `tenant_id`/`tid` y middleware Bearer
  src/http/                 Problem Details RFC 9457, login/refresh/logout, upload y mutaciones sync
  src/infra/                PBKDF2-SHA256 Node, firma QR HMAC, refresh tokens opacos, UUIDv7
  src/db/                   Schema PostgreSQL, repositorios Drizzle, UoW con `FOR UPDATE` y reintentos, migrator, seed y replicación lógica
  drizzle/                  Migraciones PostgreSQL generadas con drizzle-kit (0000–0002, inmutables)

powersync/sync-rules.yaml   Sync Streams edition 3, multi-tenant por `auth.parameter('tenant_id')`
powersync/service.yaml      Configuración PowerSync self-hosted/Cloud (JWT HS256, storage PG, sync rules)
docker/postgres/init/       Inicialización de PostgreSQL para PowerSync (base `urbanti_storage`)
Dockerfile                  Targets multi-stage: `api`, `web` (nginx) y `e2e`
docker-compose.yml          PostgreSQL 16 + API + Web PWA + PowerSync (profile `powersync`) + E2E (profile `e2e`)
e2e/sync.e2e.mjs            Prueba E2E real contra API, nginx, service worker y PostgreSQL (Fase 1 + Fase 2)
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
npm test                    # 232 tests: 101 dominio + 51 cliente + 80 API
npm run build               # build PWA/cliente + bundles API/migrate/seed/replication
cd apps/client-app/src-tauri && cargo check && cargo test   # 8 pruebas Rust (impresión + respaldos)

# Base de datos (drizzle-kit; nunca editar migraciones ya liberadas)
npm run db:generate:sqlite -w @urbanti/client-app
npm run db:generate:pg -w @urbanti/api-server
npm run db:migrate -w @urbanti/api-server          # aplica migraciones PostgreSQL
npm run db:seed -w @urbanti/api-server             # seed demo idempotente (tenant, 5 sucursales y ticket online)
npm run db:replication -w @urbanti/api-server      # crea/actualiza `powersync_role` y la publicación `powersync`

# Contenedores (E2E real y PowerSync self-hosted)
npm run docker:e2e          # down -v + build + up --profile e2e (aborta al terminar e2e)
npm run docker:down         # detiene y borra el volumen de PostgreSQL
docker compose --profile powersync up -d   # API + Web + PostgreSQL + PowerSync en :8081 (requiere .env)
```

Variables de la API (ver `apps/api-server/.env.example`): `NODE_ENV`, `HOST` (default `127.0.0.1`), `PORT` (default `3000`), `DATABASE_URL` (`postgres://…`, obligatoria en producción), `JWT_SECRET` y `QR_SIGNING_SECRET` (mínimo 32 caracteres, obligatorias cuando `DATABASE_URL` está configurada), `JWT_ISSUER` (`urbanti-api`), `JWT_AUDIENCE` (`urbanti`), `ACCESS_TOKEN_TTL_SECONDS` (60–43200, default 3600), `REFRESH_TOKEN_TTL_SECONDS` (300–7776000, default 2592000 = 30 días), `DB_LOCK_TIMEOUT_MS` (default 2000), `DB_STATEMENT_TIMEOUT_MS` (default 10000) y `POWERSYNC_REPLICATION_PASSWORD` (mínimo 16 caracteres, obligatoria solo para `db:replication`). La configuración se valida con Zod y falla al arrancar sin exponer credenciales ni secretos.

Variables de Docker Compose (ver `.env.example` en la raíz; copiar a `.env`): `POSTGRES_PASSWORD`, `JWT_SECRET`, `QR_SIGNING_SECRET`, `POWERSYNC_REPLICATION_PASSWORD`, `POWERSYNC_JWT_SECRET_B64URL` (el mismo `JWT_SECRET` codificado en base64url), `POWERSYNC_PORT` (default `8081`) y `WEB_PORT` (default `8080`).

Cliente: `VITE_API_URL` define la URL base de la API cuando el tenant no tiene `tenants.sync_endpoint_url`; en escritorio/PWA sin variable se intenta el mismo origen y, como último recurso en desarrollo, `http://127.0.0.1:3000`. La URL por tenant (nodo central VPS o DDNS) siempre tiene prioridad y solo se aceptan `http:`/`https:`.

## Docker y pruebas end-to-end

`docker-compose.yml` levanta el stack completo para pruebas reales:

- `postgres`: PostgreSQL 16 con `wal_level=logical`, `max_wal_senders=10`, `max_replication_slots=10`, healthcheck `pg_isready`, volumen `urbanti_pgdata` y creación de la base `urbanti_storage` para PowerSync (`docker/postgres/init/10_create_storage.sql`).
- `api`: imagen multi-stage `api` (Node 24 slim, usuario `node`); al arrancar ejecuta migraciones Drizzle, seed demo idempotente (tenant, 5 sucursales `SUC-01..05`, viajes y boleto online), configuración de replicación lógica (`powersync_role` + publicación `powersync` de 13 tablas) y Express en `0.0.0.0:3000`.
- `web`: nginx con el build PWA (`index.html`, `sw.js`, manifest y assets) y proxy `/api/*` hacia `api`; publica `${WEB_PORT:-8080}` en el host.
- `powersync` (profile `powersync`): imagen oficial `journeyapps/powersync-service` con `powersync/service.yaml` y `powersync/sync-rules.yaml`, storage dedicado en `urbanti_storage`, JWT HS256 compartido con la API y healthcheck `/probes/liveness`; publica `${POWERSYNC_PORT:-8081}` en el host.
- `e2e` (profile `e2e`): ejecuta `e2e/sync.e2e.mjs` y termina con código 0/1.

```bash
npm run docker:e2e
```

La prueba E2E valida la Fase 1 y las ampliaciones de la especificación v1.1.0: `/health` y `/ready`, PWA servida por nginx, `sw.js`, proxy `/api`, login `DRIVER` rechazado (403), login `DISPATCHER` con PIN que devuelve bearer y refresh token sin `pinHash`/PIN, `401` sin token, rotación de refresh token, detección de reuso con revocación de toda la familia (`401 REFRESH_TOKEN_REUSED`), logout (`204`) y rechazo posterior del refresh, upload `POS_OFFLINE` del asiento 1 que reasigna el boleto online `WEB-000001` al asiento 2 y reemite su QR firmado, replay idempotente, rechazo `400` por `tenantId`/`terminalId` distintos al token, conflicto POS–POS `409 PHYSICAL_TICKET_CONFLICT`, upload desde `CAJA-02` y verificación directa en PostgreSQL de `tickets`, `audit_logs` (`sync.conflict_reassigned`, `auth.pin_success`, `auth.refresh_reuse_detected`, `auth.logout`), `refresh_tokens` (solo hashes SHA-256, familia revocada) y del payload del QR reemitido. Después de conservar intactas esas aserciones (exactamente 3 boletos y 5 filas `refresh_tokens`), el E2E ampliado verifica: claims JWT `tenant_id`/`tid`/`role`/`terminalId`, `wal_level=logical`, publicación `powersync` con 13 tablas, rol `powersync_role`, columnas de la migración 0002 y 5 sucursales sembradas; refresh concurrente (una rotación gana y la otra responde `401 REFRESH_TOKEN_REUSED` revocando la familia); `PUT /api/sync/tickets` y replay, `PATCH` a `BOARDED` con replay, `DELETE` con tombstone `CANCELLED` y replay, `403 SYNC_TERMINAL_MISMATCH`, `409 SYNC_VERSION_CONFLICT`, `409 TICKET_ALREADY_BOARDED` y `409 TICKET_CANCELLED`; auditoría `sync.ticket_boarded`/`sync.ticket_cancelled`; paginación keyset de `GET /api/sync/changes` con tombstones y validaciones `400`/`401`; y el escenario de **5 sucursales** con 10 boletos en el viaje `…0504` (asientos 1–5 `s0→s3`, 6–8 `s0→s2`, 9–10 `s0→s3`) que deja **7 asientos bloqueados y 8 disponibles** en el tramo `s2→s3` (los boletos `s0→s2` no bloquean ese tramo) y **10 ocupados / 5 disponibles** en `s0→s2` (los boletos `s0→s3` cruzan todo el recorrido). Los secretos del compose tienen defaults solo para pruebas locales; cámbialos con `JWT_SECRET`, `QR_SIGNING_SECRET`, `POSTGRES_PASSWORD` y `POWERSYNC_REPLICATION_PASSWORD`.

## Sincronización offline-first, sesión nube y multi-sucursal

- **`SyncApiClient`** (`apps/client-app/src/sync/api-client.ts`) resuelve la URL base con prioridad `tenants.sync_endpoint_url` (nodo central/DDNS del tenant) → `VITE_API_URL` → mismo origen → `http://127.0.0.1:3000` en desarrollo; rechaza esquemas distintos de `http:`/`https:`. Valida respuestas con Zod, mapea problemas RFC 9457 a `ApiProblemError` (`status`, `code`, `requestId`, `detail`), fallos de red a `ApiNetworkError` y sesión vencida a `CloudSessionExpiredError`. No persiste ni registra tokens.
- **`CloudSessionManager`** (`src/sync/cloud-session.ts`) inicia sesión con el PIN del operador al autenticar en la terminal y rota el refresh token con **single-flight** y margen de 30 s (`ACCESS_TOKEN_REFRESH_SKEW_MS`): varias llamadas concurrentes comparten una sola rotación. Solo expira y limpia credenciales locales ante rechazo de autenticación (`AUTH_TOKEN_INVALID`, reuso/revocación, usuario inactivo); los errores de red transitorios conservan la sesión. El logout revoca en la nube en modo best-effort y siempre limpia el almacenamiento local. La instantánea pública (`getInfo`) nunca incluye access/refresh tokens.
- **`SyncEngine`** (`src/sync/sync-engine.ts`) implementa el outbox offline derivado de boletos `POS_OFFLINE` del terminal sin recibo de sincronización ni bloqueados: sube lotes de hasta 25 con `PUT /api/sync/tickets` y, ante un 4xx determinista (400/403/404/409/422), reintenta cada boleto por separado para aislar conflictos sin frenar al resto (nunca reintenta 401/429). Ante `401 AUTH_TOKEN_INVALID` refresca la sesión y reintenta una vez; si persiste, pasa a `AUTH_REQUIRED`. Aplica recibos con `updatedAt` del servidor, resuelve conflictos y avisos recientes (`ConflictNotice`), encola mutaciones `BOARDED`/`CANCELLED` después del recibo y las envía agrupadas por tipo (`PATCH`/`DELETE /api/sync/tickets`) con `baseUpdatedAt` optimista. Descarga cambios con `GET /api/sync/changes` paginando por cursor keyset `(updatedAt, id)`, hace upsert en SQLite respetando llaves foráneas y omite boletos locales aún sin subir o con mutación pendiente. Actualiza `branches.last_seen_at` cuando el `terminalId` coincide con el código de sucursal (`SUC-01..SUC-05`). `syncNow` es single-flight y expone fases `LOCAL_ONLY`, `IDLE`, `SYNCING`, `ONLINE`, `OFFLINE`, `AUTH_REQUIRED` y `ERROR`, además de `retryBlocked`/`resetState`/`notifyLocalChange`/`notifySessionChanged`.
- **Multi-sucursal (SPEC v1.1.0):** `branches` (5 sucursales sembradas `SUC-01..SUC-05`, matriz `SUC-01` enlazada a la parada `s0`), `route_stops.branch_id`, `tickets.branch_id` + `conflict_flag`, `cash_shifts.branch_id` + `backup_exported`, `trip_liquidations.branch_id` y `tenants.sync_endpoint_url`. El seed local y el de PostgreSQL comparten los mismos IDs de sucursal. La terminal demo `CAJA-01` no coincide con un código de sucursal (metadatos de respaldo con `branchId: null`); al operar con `SUC-0x` se resuelve la sucursal y su heartbeat.
- **UI:** el badge de sincronización en `AppShell` abre un monitor con estado, pendientes, mutaciones, bloqueados, conflictos recientes y última señal (`last_seen_at`) de cada sucursal, con botones para sincronizar y reintentar bloqueados; `CloudSessionBanner` muestra la sesión nube y permite cerrarla. Tras una venta POS se dispara `notifyLocalChange()` sin bloquear la impresión del boleto.

## Respaldos portátiles (`.urbanti-backup`) y restauración

- **Formato portable** (`src/backup/backup-format.ts`): `URBANTI_BACKUP_V1\n` + longitud `uint32` big-endian + metadatos JSON validados con Zod estricto + bytes de la base SQLite. Metadatos: `formatVersion: 1`, `tenantId`, `branchId`/`branchCode`/`branchName`, `terminalId`, `createdAt`, `source` (`MANUAL` | `Z_CLOSE` | `PRE_RESTORE`), `databaseBytes`, `databaseSha256`, `migrationIds` y `schemaVersion: "1.1.0"`. Extensión `.urbanti-backup` y nombres sugeridos por sucursal, terminal, fecha y origen (p. ej. `urbanti-corte-z-suc-01-…`).
- **Creación caliente:** `BackupService.createBackup` usa `VACUUM INTO` en `NodeSqlite`/`TauriSqlite` y `db.export()` en Sql.js (`SqlJs`), calcula SHA-256 (WebCrypto) y guarda metadatos de migraciones aplicadas. En Tauri, `prepare_snapshot_path`/`read_database_snapshot` generan el snapshot dentro del directorio de configuración de la app con contención de rutas, límite de 512 MiB, validación de cabecera SQLite y borrado del temporal.
- **Validación previa a restaurar** (`src/backup/sqlite-validator.ts`): verifica magic, tamaño, SHA-256, cabecera SQLite; abre una copia aislada con `sql.js` y ejecuta `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, presencia de tablas núcleo, correspondencia de migraciones aplicadas contra la lista conocida y que el tenant del respaldo sea el único y coincida con el actual. Códigos: `INVALID_ARCHIVE`, `INTEGRITY_CHECK_FAILED`, `TENANT_MISMATCH`, `SCHEMA_INCOMPATIBLE`.
- **Restauración con PIN `OWNER`:** después de validar el archivo, `restoreBackup` re-autentica al propietario con `AuthenticateWithPinUseCase` restringido a `OWNER` (rol, usuario activo, bloqueo por intentos fallidos y auditoría). Un PIN inválido, un rol no autorizado o un tenant ajeno se rechazan **antes** de crear puntos de restauración o tocar la base viva. Al confirmar: guarda un punto `PRE_RESTORE` (rollback), reemplaza la base con `replaceDatabase`, ejecuta las migraciones SQLite pendientes (con rollback best-effort si falla), registra auditoría `backup.restored` (`entityType: 'backup'`, `entityId: databaseSha256` y `restorePointId` en metadatos, sin PIN ni secretos) y notifica a `SyncEngine` (`resetState`) para descartar estado de sync obsoleto. En escritorio, `replace_local_database` valida la cabecera, escribe un temporal, respalda la base anterior, elimina sidecars `-wal`/`-shm`/`-journal`, hace rename atómico y devuelve errores genéricos sin rutas.
- **Puntos de restauración:** `RestorePointStore` usa IndexedDB (`urbanti-backups` / `restore-points`) con fallback en memoria; `listRestorePoints` devuelve solo resúmenes sin bytes. La UI `/backup` (nav **Respaldos**) permite crear y guardar un respaldo, seleccionar/parsear un archivo y confirmar la restauración con PIN `OWNER`, y lista los puntos disponibles.
- **Auto-respaldo tras corte Z:** `runAutoBackupAfterShiftClose` crea un respaldo `Z_CLOSE`, pide destino al operador y marca `cash_shifts.backup_exported = true` (auditoría `cash_shift.backup_exported`) **solo** si el archivo se guardó; cancelar o fallar lo deja en `false`, muestra un mensaje seguro sin rutas ni trazas y nunca bloquea el cierre de turno.
- **Plataforma:** en Tauri se usan `@tauri-apps/plugin-dialog` (`save`/`open`, versión 2.9.0) y `@tauri-apps/plugin-fs` (`writeFile`/`readFile`, versión 2.8.0) con permisos `dialog:allow-open`, `dialog:allow-save`, `fs:allow-read-file` y `fs:allow-write-file`; el alcance de archivos lo concede el diálogo nativo. En navegador/PWA se usa descarga por `Blob` y selector `<input type="file">`. `tauri-plugin-sql` 2.7.0 se cierra y reabre alrededor del reemplazo de la base.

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
- `POST /api/auth/login` → `{ tenantId, userId, pin, terminalId }` (Zod estricto). Ejecuta `AuthenticateWithPinUseCase` (rol `OWNER`/`DISPATCHER`, usuario activo, bloqueo por 5 fallos en 5 min derivado de `audit_logs`) y responde `200` con `accessToken` JWT HS256 (`sub`, `tid`, `tenant_id`, `role`, `terminalId`, `jti`, `iat`, `exp`; `tid` y `tenant_id` deben coincidir y `tenant_id` es el claim que consume PowerSync), `tokenType: "Bearer"`, `expiresInSeconds`, `accessTokenExpiresAt`, `refreshToken` opaco (32 bytes aleatorios base64url), `refreshExpiresInSeconds`, `refreshTokenExpiresAt`, `lease` (12 h) y `user` sin `pinHash`. Errores: `401 INVALID_PIN`, `403 FORBIDDEN_ROLE`, `404 USER_NOT_FOUND`, `429 AUTH_LOCKED` (con `details.retryAfterSeconds`).
- `POST /api/auth/refresh` → `{ refreshToken }` (Zod estricto). Hashea el token con SHA-256 y dentro de una transacción bloquea la fila (`SELECT ... FOR UPDATE` en PostgreSQL) para rotarla atómicamente: la fila anterior queda `ROTATED` con `replaced_by_token_id`, se inserta un nuevo refresh token de la misma familia (solo hash) y se responde `200` con nuevo `accessToken`, nuevo `refreshToken`, expiraciones y `user` sin `pinHash`. Si se presenta un token ya rotado se trata como **reuso**: se revoca toda la familia activa (`REUSE_DETECTED`), se audita `auth.refresh_reuse_detected` y se responde `401 REFRESH_TOKEN_REUSED` (el commit conserva la revocación). Tokens desconocidos/revocados → `401 REFRESH_TOKEN_INVALID`; expirados → `401 REFRESH_TOKEN_EXPIRED` con revocación `TOKEN_EXPIRED`. En cada refresh se revalida que el usuario siga activo y con rol permitido; si no, se revoca la familia (`USER_DENIED`), se audita `auth.refresh_denied` y se responde `403/404` (`USER_INACTIVE`, `FORBIDDEN_ROLE`, `USER_NOT_FOUND`). Formato inválido → `400 VALIDATION_ERROR`.
- `POST /api/auth/logout` → `{ refreshToken }`. Revoca toda la familia (desde cualquier token de la misma, incluso uno ya rotado) con motivo `LOGOUT`, audita `auth.logout` y responde `204`. Tokens desconocidos son no-op idempotente para no filtrar validez.
- `POST /api/sync/upload` y `PUT /api/sync/tickets` (alias idéntico) → requieren `Authorization: Bearer <token>` (401 `AUTH_TOKEN_INVALID` con `WWW-Authenticate` si falta o es inválido/expirado) y body `{ tickets: SyncedPosTicket[] }` (1–25, `.strict()`, sin `tenantId`/`actor`/`terminalId` de nivel superior). El tenant, actor y terminal salen **solo** de los claims firmados; cada ticket debe coincidir con ellos. Procesa secuencialmente con `ReconcileSyncedPosTicketUseCase` (transacción por ticket, `trips ... FOR UPDATE` para serializar subidas concurrentes del mismo viaje en PostgreSQL, rol `OWNER`/`DISPATCHER` revalidado en el caso de uso). Responde `200` con `results[]` (`index`, `ticketId`, `folio`, `replayed`, `status`, `seatNumber`, `updatedAt`, `resolutions[]`) y `summary { received, applied, replayed }`. Un fallo en un ítem devuelve Problem Details y deja confirmados los ítems anteriores; el reintento del lote completo es idempotente por `ticket.id`. Incluye `branchId` y `conflictFlag` en los tickets (SPEC v1.1.0).
- `PATCH /api/sync/tickets` → `{ mutations: [{ ticketId, baseUpdatedAt, boardedAt }] }` (1–25, Zod estricto). Marca boletos como `BOARDED` solo desde su terminal de origen (`403 SYNC_TERMINAL_MISMATCH` si viene de otra) y con concurrencia optimista (`409 SYNC_VERSION_CONFLICT` si `baseUpdatedAt` no coincide con el servidor). Replay del mismo `boardedAt` es idempotente (`replayed: true`); un boleto ya abordado con otro `boardedAt` → `409 TICKET_ALREADY_BOARDED`; un boleto cancelado → `409 TICKET_CANCELLED`; inexistente → `404 NOT_FOUND`. Responde `200` con `results[]` (`status`, `boardedAt`, `deletedAt`, `updatedAt`) y `summary`; audita `sync.ticket_boarded`.
- `DELETE /api/sync/tickets` → `{ mutations: [{ ticketId, baseUpdatedAt }] }` (1–25). Soft-delete como tombstone `CANCELLED` con `deletedAt` (la fila permanece para replicar la liberación del asiento), con las mismas reglas de terminal y versión (`SYNC_TERMINAL_MISMATCH`, `SYNC_VERSION_CONFLICT`). Replay es idempotente; boletos abordados no se pueden cancelar (`409 TICKET_ALREADY_BOARDED`); audita `sync.ticket_cancelled`.
- `GET /api/sync/changes?since=<ISO>&sinceId=<id>&limit=<1..200>` → descarga incremental de boletos del tenant (incluye tombstones `CANCELLED`) ordenada por `(updated_at, id)` con paginación keyset; `since` y `sinceId` deben enviarse juntos o ambos omitirse (`400 VALIDATION_ERROR`), `limit` por defecto 100. Responde `200` con `{ tickets, nextCursor, hasMore }`; el rol del actor se revalida contra la base.
- Cualquier ruta desconocida → `404` `application/problem+json` con `type`, `title`, `status`, `detail`, `code`, `instance`, `requestId`.
- Errores `DomainError` → status mapeado por `httpStatusForErrorCode` y `code` estable; `ZodError` → `400 VALIDATION_ERROR` con `errors[]`; JSON inválido → `400 INVALID_JSON`; cuerpo `> 100kb` → `413 PAYLOAD_TOO_LARGE`; errores inesperados → `500 INTERNAL_ERROR` genérico (el detalle solo se registra en el servidor).
- Cabeceras: `X-Request-Id` (acepta uno válido del cliente o genera UUID), `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Cross-Origin-Resource-Policy`, `CSP` restrictivo y `Cache-Control: no-store`; `x-powered-by` deshabilitado.
- Con `DATABASE_URL` + secretos configurados, el servidor monta los endpoints `/api/*`; sin base solo expone `/health` y `/ready` (los tests de API usan casos de uso con repositorios en memoria).

## PowerSync (`powersync/sync-rules.yaml` y `service.yaml`)

- **Sync Streams `edition: 3`** con `auto_subscribe: true` (los `bucket_definitions` legacy están deprecados).
- Todo stream filtra por el claim firmado `auth.parameter('tenant_id')`; nunca se usan `subscription.parameter` ni `connection.parameter` para aislar tenants. La API emite `tenant_id` (y `tid` por compatibilidad) en el JWT HS256 y PowerSync comparte el mismo `JWT_SECRET` (`POWERSYNC_JWT_SECRET_B64URL`).
- **13 tablas sincronizadas**: `tenants`, `branches`, `users`, `routes`, `route_stops`, `route_fares`, `vehicles`, `drivers`, `trips`, `tickets`, `cash_shifts`, `trip_liquidations`, `audit_logs`. La lista coincide con `POWERSYNC_TABLES` en `apps/api-server/src/db/replication.ts` y con la publicación lógica `powersync`.
- **Replicación lógica:** `npm run db:replication` (y el arranque de la API en Docker) ejecuta `ensurePowerSyncReplication`: verifica `wal_level=logical`, crea/actualiza `powersync_role` (`LOGIN REPLICATION` + `SELECT` sobre las 13 tablas), crea la publicación `powersync` o agrega tablas faltantes y formatea todo el DDL en el servidor con `format('%I'/'%L', ...)` y parámetros ligados (nunca concatena identificadores en el cliente). El servicio PowerSync usa `powersync/service.yaml`: conexión de replicación con `PS_SOURCE_URI`, storage dedicado en la base `urbanti_storage` (`PS_STORAGE_URI`), JWT HS256 con `PS_JWT_SECRET_B64URL`, sync rules montadas desde `powersync/sync-rules.yaml` y puerto `8080` interno (`${POWERSYNC_PORT:-8081}` en el host).
- **`counters` no se sincroniza**: cada terminal o canal online tiene su propio contador de folios (`URB-<terminal>-<año>-<secuencia>` / `URB-WEB-…` / `URB-APP-…`), de modo que las ventas offline concurrentes nunca colisionan. Compartir contadores mutables sin conexión duplicaría o saltaría folios; la autoridad central de folios queda para cuando se conecte el upload/sync.
- **`seat_locks` no se sincroniza** como tabla permanente; solo se reciben `tickets` confirmados y los bloqueos activos se consultan en línea. Un lock jamás se materializa como boleto hasta confirmar pago.
- **`refresh_tokens` no se sincroniza**: son credenciales de sesión en la nube (solo hashes SHA-256) y viven exclusivamente en PostgreSQL; los terminales conservan su lease offline de 12 h y llaman a `/api/auth/*` directamente. La tabla existe también en SQLite solo como espejo de paridad de esquema, sin datos ni stream de PowerSync.

### Despliegue Cloud / VPS con DDNS y TLS

1. Copiar `.env.example` a `.env` y generar secretos aleatorios de al menos 32 caracteres para `JWT_SECRET`/`QR_SIGNING_SECRET`, mínimo 16 para `POWERSYNC_REPLICATION_PASSWORD` y `POSTGRES_PASSWORD`; calcular `POWERSYNC_JWT_SECRET_B64URL` a partir del mismo `JWT_SECRET` (comando en `.env.example`).
2. Levantar el stack con `docker compose --profile powersync up -d` (PostgreSQL con `wal_level=logical`, API con migraciones/seed/replicación, PWA y PowerSync). El puerto de la PWA es `${WEB_PORT:-8080}`, el de la API `${API_PORT:-3000}` y el de PowerSync `${POWERSYNC_PORT:-8081}`.
3. Exponer un proxy inverso (Caddy/Nginx/Traefik) con **TLS obligatorio** delante de la API/PWA y de PowerSync; el cliente solo acepta `http:`/`https:` en `tenants.sync_endpoint_url` y usa HTTPS en producción. En nodos con IP dinámica publicar la API detrás de un hostname DDNS y guardar esa URL en `tenants.sync_endpoint_url` (columna añadida en la migración 0002): tiene prioridad sobre `VITE_API_URL` y el mismo origen. Las terminales solo cambian el endpoint del tenant sin recompilar.
4. Restringir el acceso al puerto de replicación PostgreSQL (no debe publicarse al exterior; PowerSync se conecta por la red interna de Compose) y rotar `POWERSYNC_REPLICATION_PASSWORD`/`JWT_SECRET` periódicamente.
5. El seed crea 5 sucursales (`SUC-01`..`SUC-05`, matriz `SUC-01`); cada terminal se identifica con el código de su sucursal para que `SyncEngine` reporte `branches.last_seen_at` y el monitor muestre el estado por sucursal.

## Decisiones y desviaciones documentadas

- **`READY_TO_DEPART`**: `SPEC-UrbanTi.md` (4.1) menciona este estado, pero el enum aprobado de `trips.status` no lo incluye. Se resolvió con el estado `BOARDING` más el predicado de dominio `isReadyToDepart(trip, minPassengers)`, sin alterar el enum. Ver `SPEC-UrbanTi.md` y `packages/shared-domain/src/scheduling.ts`.
- **Extensiones de esquema** para soportar requisitos de `AGENTS.md`: tablas `users`, `counters`, `audit_logs`, `refresh_tokens` (solo nube, hash SHA-256, no sincronizada); columnas `tickets.sale_group_id`, `sale_idempotency_key`, `cash_shift_id`, `tax_rate_bps`, `tax_cents`, `status`, `terminal_id`, `created_by_user_id`; `routes.min_passengers_to_depart`, `fixed_schedule_cutoff_minutes`, `driver_commission_bps`; `trips.departed_at`, `arrived_at`; `trip_liquidations.commission_rate_bps`.
- **Esquema v1.1.0 (multi-sucursal y respaldos):** migración `0002` en ambos motores — `0002_pretty_surge.sql` (SQLite) y `0002_flat_shiva.sql` (PostgreSQL), generadas con drizzle-kit. Añade la tabla `branches` (`id`, `tenant_id`, `code`, `name`, `route_stop_id`, `address`, `is_main_hub`, `last_seen_at`, `is_active`) con FKs a `tenants` y `route_stops`; `route_stops.branch_id`; `tickets.branch_id` + `tickets.conflict_flag` (default `false`); `cash_shifts.branch_id` + `cash_shifts.backup_exported` (default `false`); `trip_liquidations.branch_id`; y `tenants.sync_endpoint_url`. Los seeds local y PostgreSQL siembran 5 sucursales (`SUC-01`..`SUC-05`, matriz `SUC-01` enlazada a la parada `s0`). Es una ampliación aditiva solicitada por la spec v1.1.0, sin editar migraciones ya liberadas.
- **Respaldos `.urbanti-backup`:** archivo binario con cabecera `URBANTI_BACKUP_V1`, metadatos JSON validados con Zod estricto y snapshot SQLite (`VACUUM INTO` / `db.export()`) con SHA-256. El restore valida magic, hash, integridad (`PRAGMA integrity_check`), llaves foráneas, tablas núcleo, migraciones y tenant antes de pedir PIN `OWNER` (re-autenticación con `AuthenticateWithPinUseCase` restringido a `OWNER`), guarda un punto `PRE_RESTORE`, reemplaza la base (rename atómico y limpieza de sidecars) y audita `backup.restored` sin secretos. El auto-respaldo tras corte Z solo marca `cash_shifts.backup_exported = true` si el archivo se guardó realmente. Ver sección de respaldos.
- **PowerSync y replicación:** el claim firmado `tenant_id` del JWT HS256 es el único usado por los sync streams; `tid` se conserva por compatibilidad. `ensurePowerSyncReplication` crea/actualiza `powersync_role` y la publicación `powersync` (13 tablas) de forma idempotente y usa `format('%I'/'%L', ...)` con parámetros ligados; cada parámetro se castea explícitamente a `::text` porque `format` de PostgreSQL es variádico y no infiere tipos de parámetros sin cast (detectado y cubierto por prueba de regresión en `apps/api-server/tests/replication.test.ts`).
- **Tauri v2 (respaldos):** se añadieron `tauri-plugin-dialog@2.9.0` (`save`/`open`), `tauri-plugin-fs@2.8.0` (`writeFile`/`readFile`) y `tauri-plugin-sql@2.7.0` con permisos mínimos `dialog:allow-open`, `dialog:allow-save`, `fs:allow-read-file`, `fs:allow-write-file`, `sql:default`/`sql:allow-execute` y permisos propios para `prepare_snapshot_path`, `read_database_snapshot`, `replace_local_database` y `print_escpos`. El alcance de archivos lo concede el diálogo nativo; el snapshot temporal vive en el directorio de configuración de la app con contención de rutas y límite de 512 MiB.
- **PIN y sesiones**: el cliente usa PBKDF2-SHA256 con WebCrypto y la API Node usa PBKDF2-SHA256 (`node:crypto`, 600 000 iteraciones por defecto) byte a byte compatible con los hashes del seed offline. El lease offline es local de 12 h; la API emite access tokens JWT HS256 firmados con `jose` (TTL configurable 60–43200 s) y valida la firma, issuer, audience y expiración. Los refresh tokens son opacos (32 bytes aleatorios base64url), se persisten solo como SHA-256, rotan atómicamente con bloqueo de fila (`FOR UPDATE`), detectan reuso revocando la familia completa y se revocan en logout o si el usuario deja de estar activo/autorizado; nunca aparecen en `audit_logs` ni en respuestas de error.
- **Dependencias y vulnerabilidades**: versiones actualizadas y verificadas con Context7: `typescript@^7.1.2` (compilador nativo; se eliminó `baseUrl` de `apps/client-app/tsconfig.json` por ser opción removida en TS 7), `vite@^8.4.6`, `@vitejs/plugin-react@^6.4.0`, `vitest@5.1.2`, `express@^5.3.0`, `pg@^8.23.1`, `jose@^6.3.1`, `esbuild@^0.28.2`, `tsx@^4.23.18`, `@types/node@^26.6.12`. Los `overrides` raíz (`@esbuild-kit/core-utils.esbuild = ^0.28.2`, `workbox-build.glob = ^15.0.20`) requieren `package-lock.json` regenerado y dejan `npm audit` en **0 vulnerabilidades (0/0/0/0/0)**. `npm ls` puede reportar `invalid` por esos overrides fuera de rango, pero typecheck, tests, build, drizzle-kit y el build Docker funcionan.
- **Secretos QR**: el cliente Fase 1 usa un secreto HMAC local por dispositivo (`urbanti.qr.secret.v1`); la API firma los QR reemitidos con `QR_SIGNING_SECRET` (mínimo 32 caracteres). El aprovisionamiento por tenant/terminal desde el backend queda pendiente.
- **Seed PostgreSQL**: replica los IDs demo del seed SQLite (incluidas las 5 sucursales `SUC-01`..`SUC-05` y el viaje `…0504`), enlaza la matriz `SUC-01` con la parada `s0` e inserta un boleto online `WEB_PWA` pagado (`WEB-000001`, asiento 1) para probar la reasignación por prioridad POS. Es idempotente por `tenant_id` demo.
- **Impresión**: el adaptador ESC/POS nativo se validó con `cargo check` y pruebas unitarias Rust (`cargo test`, 8 pruebas: 5 de impresión y 3 de respaldos), pero no se probó con una impresora térmica física.
- **Migraciones SQLite**: `apps/client-app/drizzle/0000_sturdy_bloodscream.sql`, `0001_smiling_brother_voodoo.sql` y `0002_pretty_surge.sql`; **migraciones PostgreSQL**: `apps/api-server/drizzle/0000_dazzling_marvex.sql`, `0001_shallow_zzzax.sql` y `0002_flat_shiva.sql`. Todas generadas con drizzle-kit (inmutables) y verificadas por los tests de paridad de esquemas y sincronización/reglas de negocio.
- **Contexto consultado (Context7):** documentación versionada de Drizzle ORM/Kit, Express 5, Zod 4, PowerSync Service y SDK/self-hosted, PostgreSQL 16 (replicación lógica, `format`), Tauri v2 `plugin-dialog` (2.9.0), `plugin-fs` (2.8.0) y `plugin-sql` (2.7.0), incluyendo permisos ACL y ruta de SQLite relativa a `BaseDirectory::AppConfig`. Las specs y ADRs de UrbanTi siempre tuvieron prioridad.

## Estado actual

**Fase 1 completada:** dominio puro y casos de uso, persistencia SQLite offline (Tauri/Sql.js/Node), POS con mapa de asientos y tramos intermedios, impresión ESC/POS con fallback, corte X/Z con CSV, shell Tauri v2 con comando de impresión validado, API base con Problem Details, schema PostgreSQL espejo y reglas PowerSync.

**Fase 2 integrada sobre SPEC v1.1.0 (completado en esta iteración):**

- **Autenticación y sesión:** PIN offline con PBKDF2-SHA256, auditoría sin secretos, lockout por intentos fallidos (`INVALID_PIN` / `AUTH_LOCKED`), lease de 12 h, terminal ID persistente, folios multi-terminal/canal y UUIDv7 monotónico. API con `POST /api/auth/login` (PIN + JWT HS256 `jose` con claims `tenant_id`/`tid`/`role`/`terminalId`), refresh tokens opacos rotativos con SHA-256, rotación atómica (`FOR UPDATE`), detección de reuso con revocación de familia, logout y refresh concurrente verificado (una rotación gana; la otra devuelve `401 REFRESH_TOKEN_REUSED`).
- **Sincronización offline-first:** `SyncApiClient`, `CloudSessionManager` (refresh single-flight con margen de 30 s) y `SyncEngine` (outbox derivado de boletos POS sin recibo, subida en lotes de 25 con aislamiento individual de 4xx deterministas, mutaciones `BOARDED`/`CANCELLED` con `baseUpdatedAt` optimista, descarga keyset paginada con tombstones, upsert SQLite respetando FKs, heartbeat `branches.last_seen_at`, avisos de conflicto y fases `LOCAL_ONLY`/`IDLE`/`SYNCING`/`ONLINE`/`OFFLINE`/`AUTH_REQUIRED`/`ERROR`).
- **API de sincronización:** `POST /api/sync/upload` y `PUT /api/sync/tickets` (transaccionales, idempotentes por `ticket.id`, conflicto POS con prioridad física y reemisión de QR), `PATCH /api/sync/tickets` (abordaje), `DELETE /api/sync/tickets` (tombstone `CANCELLED`), `GET /api/sync/changes` (keyset `(updatedAt, id)`), errores estables (`PHYSICAL_TICKET_CONFLICT`, `SYNC_VERSION_CONFLICT`, `SYNC_TERMINAL_MISMATCH`, `TICKET_ALREADY_BOARDED`, `TICKET_CANCELLED`), repositorios PostgreSQL con `FOR UPDATE`, timeouts transaccionales y reintentos ante errores transitorios.
- **Multi-sucursal:** `branches`, `branch_id` en paradas/boletos/turnos/liquidaciones, `tickets.conflict_flag`, `cash_shifts.backup_exported`, `tenants.sync_endpoint_url`, seed de 5 sucursales y monitor de sincronización por sucursal en la UI. El escenario E2E de 5 sucursales y 10 boletos valida la disponibilidad por tramos (`s2→s3`: 7 ocupados / 8 disponibles; `s0→s2`: 10 ocupados / 5 disponibles).
- **Respaldos y restauración:** formato `.urbanti-backup` con SHA-256, snapshot caliente `VACUUM INTO`/`db.export()`, validación completa (`PRAGMA integrity_check`, FKs, tenant, migraciones), restore con PIN `OWNER`, punto `PRE_RESTORE`, auditoría `backup.restored`, página `/backup`, auto-respaldo tras corte Z y comandos Tauri `prepare_snapshot_path`/`read_database_snapshot`/`replace_local_database`.
- **Infraestructura y calidad:** PowerSync self-hosted configurado (`service.yaml`, 13 tablas, rol de replicación, storage dedicado), stack Docker con PostgreSQL 16 lógico + API + nginx PWA + perfil `powersync`, E2E ampliado en contenedores, 232 pruebas Vitest (101 dominio + 51 cliente + 80 API) y 8 pruebas Rust.

**Pendiente de Fase 2 (fuera del alcance de esta iteración):** runtime PowerSync en cliente (`.web`/`.react`/`.node`) y su connector contra la API, bloqueos efímeros `seat_locks` en línea, secretos QR provisionados por tenant/terminal, pasarelas Mercado Pago/Conekta y webhooks idempotentes, CFDI 4.0, validador QR móvil y pruebas en impresora térmica física + ejecución Tauri real.
