# UrbanTi by DevTiMx

Plataforma de taquilla y operación **offline-first** para líneas de transporte en México. Este repositorio contiene la **Fase 1**: cimientos del monorepo, dominio compartido puro, taquilla POS offline (venta por tramos intermedios, impresión de boleto con QR y corte de caja), esquemas Drizzle SQLite/PostgreSQL, API base con Problem Details (RFC 9457), shell Tauri v2 y reglas de sincronización PowerSync (Sync Streams, edition 3).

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
  src/use-cases/            SellTicket, Open/Close/GetCashShiftReport, DispatchTrip
  src/testing/in-memory.ts  Repositorios en memoria + reloj/IDs de prueba

apps/client-app/            React 19 + Vite + Tailwind v4 + TanStack Router/Query + Zustand
  src/features/pos/         Mapa de asientos, tarifas, cobro, atajos F1–F9, reimpresión
  src/features/cash-shift/  Apertura de turno, corte X/Z, arqueo, CSV, historial
  src/db/                   Schema SQLite (13 tablas), migraciones, repositorios, seed
  src/db/drivers/           TauriSqlite, SqlJs (PWA) y NodeSqlite (solo tests)
  src/hardware/printer/     Encoder ESC/POS, formato 58/80 mm, adaptador Tauri y navegador
  src-tauri/                Shell Tauri v2 + comando Rust `print_escpos` (RAW al spooler)
  drizzle/                  Migración SQLite generada con drizzle-kit (inmutable)

apps/api-server/            Express 5 + PostgreSQL + Drizzle (espejo del schema SQLite)
  src/app.ts                `/health`, `/ready` y error boundary RFC 9457
  src/http/problem-details.ts
  src/db/schema/postgres.ts Schema PostgreSQL espejo (paridad verificada por tests)
  drizzle/                  Migración PostgreSQL generada con drizzle-kit (inmutable)

powersync/sync-rules.yaml   Sync Streams edition 3, multi-tenant por `auth.parameter('tenant_id')`
```

## Requisitos

- Node.js `>= 22` (probado con Node 24.19 y npm 11).
- Rust `>= 1.77.2` y las dependencias de [Tauri v2](https://v2.tauri.app/start/prerequisites/) solo si se compila la app de escritorio.
- PostgreSQL 16+ solo para la API en ejecución real (los tests no requieren base de datos).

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
npm test                    # 102 tests: 58 dominio + 19 cliente + 25 API
npm run build               # build PWA/cliente + bundle API

# Base de datos (drizzle-kit; nunca editar migraciones ya liberadas)
npm run db:generate:sqlite -w @urbanti/client-app
npm run db:generate:pg -w @urbanti/api-server
```

Variables de la API (ver `apps/api-server/.env.example`): `NODE_ENV`, `HOST` (default `127.0.0.1`), `PORT` (default `3000`) y `DATABASE_URL` (`postgres://…`, obligatoria en producción). La configuración se valida con Zod y falla al arrancar sin exponer credenciales.

## Flujo offline de taquilla

1. **Apertura de turno** obligatoria antes de vender (`/corte`): fondo inicial en MXN, operador y terminal (`CAJA-01`).
2. **Venta POS** (`/pos`):
   - Selección de fecha (Hoy/Mañana) y corrida; origen/destino habilitados solo si la ruta permite tramos intermedios.
   - Ocupación calculada por **solapamiento de intervalos** contra boletos activos del viaje; se permiten tramos adyacentes `[P0, P1)` y `[P1, P2)`.
   - Tarifas `ADULT`, `CHILD`, `INAPAM`, `STUDENT`; precios e IVA en centavos enteros.
   - Cobro en efectivo, tarjeta o transferencia (efectivo calcula cambio y botón de pago exacto).
   - Atajos: `F1` nombre, `F2` tarifa, `F3` método de pago, `F4` pago exacto, `F9` cobrar, `Esc` limpiar.
   - Cada venta usa una clave de idempotencia que rota con cada cambio del carrito; reintentos no duplican boletos.
3. **Boleto**: folio local por terminal (`CAJA-01-FAC-000001`), token QR firmado con HMAC-SHA256 (secreto local en `localStorage`, Fase 1), leyendas LFPDPPP y seguro de viajero en el formato de impresión.
4. **Impresión**:
   - Escritorio Tauri con impresora configurada (nombre del spooler en Windows; dispositivo `/dev/…` en Unix): bytes RAW ESC/POS 58 mm (32 columnas) u 80 mm (48 columnas), QR nativo `GS ( k` y corte `GS V 65 3`.
   - Sin impresora configurada o en PWA: fallback del navegador con recibo en iframe de 58/76 mm y QR como imagen.
5. **Corte de caja** (`/corte`): reporte X (parcial) y Z (cierre con arqueo, diferencia y notas), desglose por método, tabla de boletos, exportación CSV, impresión del corte e historial. Un turno cerrado bloquea nuevas ventas.

### Contrato IPC de impresión

`invoke('print_escpos', { printerName: string | null, data: number[] })` → `Result<(), string>`.

El comando Rust valida el payload antes de tocar el sistema: no vacío, `<= 64 KiB`, nombre sin caracteres de control y `<= 220` bytes; en Unix solo acepta dispositivos de carácter bajo `/dev/` (rechaza `..` y archivos regulares). Los errores regresan mensajes genéricos con código del spooler, sin rutas ni trazas. El permiso `allow-print-escpos` se genera desde `build.rs` y se concede explícitamente en `src-tauri/capabilities/default.json` junto con `core:default`, `sql:default` y `sql:allow-execute` (mínimo privilegio).

## API (Fase 1)

- `GET /health` → liveness sanitizado (`status`, `service`, `version`, `timestamp`).
- `GET /ready` → `200` si `SELECT 1` funciona; `503` Problem Details si no hay base o falla (sin filtrar credenciales ni detalles internos).
- Cualquier ruta desconocida → `404` `application/problem+json` con `type`, `title`, `status`, `detail`, `code`, `instance`, `requestId`.
- Errores `DomainError` → status mapeado por `httpStatusForErrorCode` y `code` estable; `ZodError` → `400 VALIDATION_ERROR` con `errors[]`; JSON inválido → `400 INVALID_JSON`; cuerpo `> 100kb` → `413 PAYLOAD_TOO_LARGE`; errores inesperados → `500 INTERNAL_ERROR` genérico (el detalle solo se registra en el servidor).
- Cabeceras: `X-Request-Id` (acepta uno válido del cliente o genera UUID), `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Cross-Origin-Resource-Policy`, `CSP` restrictivo y `Cache-Control: no-store`; `x-powered-by` deshabilitado.

## PowerSync (`powersync/sync-rules.yaml`)

- **Sync Streams `edition: 3`** con `auto_subscribe: true` (los `bucket_definitions` legacy están deprecados).
- Todo stream filtra por el claim firmado `auth.parameter('tenant_id')`; nunca se usan `subscription.parameter` ni `connection.parameter` para aislar tenants.
- Tablas sincronizadas: `tenants`, `users`, `routes`, `route_stops`, `route_fares`, `vehicles`, `drivers`, `trips`, `cash_shifts`, `tickets`, `trip_liquidations`, `audit_logs`.
- **`counters` no se sincroniza**: los folios son locales por terminal en Fase 1; compartir contadores mutables sin conexión duplicaría o saltaría folios. Requiere autoridad de folios o asignación por terminal en Fase 2.
- **`seat_locks` no se sincroniza** como tabla permanente; solo se reciben `tickets` confirmados y los bloqueos activos se consultan en línea. Un lock jamás se materializa como boleto hasta confirmar pago.

## Decisiones y desviaciones documentadas

- **`READY_TO_DEPART`**: `SPEC-UrbanTi.md` (4.1) menciona este estado, pero el enum aprobado de `trips.status` no lo incluye. Se resolvió con el estado `BOARDING` más el predicado de dominio `isReadyToDepart(trip, minPassengers)`, sin alterar el enum. Ver `SPEC-UrbanTi.md` y `packages/shared-domain/src/scheduling.ts`.
- **Extensiones de esquema** para soportar requisitos de `AGENTS.md`: tablas `users`, `counters`, `audit_logs`; columnas `tickets.sale_group_id`, `sale_idempotency_key`, `cash_shift_id`, `tax_rate_bps`, `tax_cents`, `status`, `terminal_id`, `created_by_user_id`; `routes.min_passengers_to_depart`, `fixed_schedule_cutoff_minutes`, `driver_commission_bps`; `trips.departed_at`, `arrived_at`; `trip_liquidations.commission_rate_bps`.
- **PIN y sesiones**: el seed crea usuarios con `pin_hash = 'LOCKED_NO_PIN_CONFIGURED'` y la UI selecciona un operador demo; el hashing Argon2id/bcrypt y el lease de autorización offline quedan para Fase 2.
- **Secretos QR**: Fase 1 usa un secreto HMAC local por dispositivo (`urbanti.qr.secret.v1`); en producción debe provisionarse por tenant/terminal desde el backend.
- **Impresión**: el adaptador ESC/POS nativo se validó con `cargo check` y pruebas unitarias Rust (`cargo test --lib`), pero no se probó con una impresora térmica física.
- **Migración SQLite**: `apps/client-app/drizzle/0000_sturdy_bloodscream.sql`; **migración PostgreSQL**: `apps/api-server/drizzle/0000_dazzling_marvex.sql`. Ambas generadas con drizzle-kit y verificadas por el test de paridad de esquemas.

## Estado Fase 1

Completado: dominio puro y casos de uso, persistencia SQLite offline (Tauri/Sql.js/Node), POS con mapa de asientos y tramos intermedios, impresión ESC/POS con fallback, corte X/Z con CSV, shell Tauri v2 con comando de impresión validado, API base con Problem Details, schema PostgreSQL espejo y reglas PowerSync.

Pendiente / fuera de alcance de Fase 1: autenticación real con PIN + Argon2id y refresh tokens rotativos, PowerSync runtime + API de upload/sync con resolución de conflictos, pasarelas Mercado Pago/Conekta y webhooks, CFDI 4.0, validación QR de abordaje en móvil, y pruebas en hardware thermal real.
