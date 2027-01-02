# Despliegue de UrbanTi by DevTiMx (Fase 2: Cloud VPS o nodo matriz con DDNS + TLS)

Esta carpeta contiene los artefactos para ejecutar el stack de producción
(PostgreSQL 16 con replicación lógica + API Express + PowerSync + PWA + proxy TLS)
en dos topologías soportadas por `SPEC-UrbanTi.md` v1.1.0:

| Topología | Cuándo usarla | Artefactos principales |
| --- | --- | --- |
| **A. Cloud VPS** | El cliente tiene dominio y un VPS con IP pública fija. | `docker-compose.prod.yml`, `Caddyfile`, `prod.env.example` |
| **B. Nodo matriz con DDNS + TLS** | El servidor corre en la PC/equipo de la terminal matriz con IP dinámica o detrás de NAT. | Los anteriores + `ddns/*` (DuckDNS) o `cloudflare-tunnel.yml` (sin abrir puertos) |
| **C. Nginx con certificados propios** | El operador ya administra Nginx/certbot u otra terminación TLS. | `nginx/urbanti.conf` |

Solo el proxy publica los puertos `80/443` (y `443/udp` para HTTP/3). PostgreSQL,
la API y PowerSync quedan en la red interna `backend` de Compose y nunca se
exponen directamente a internet.

---

## 1. Preparación común

Requisitos en el host: Docker Engine 24+ con Compose v2, Git, `openssl` y
acceso a los puertos `80`/`443` (o un túnel saliente si se usa Cloudflare Tunnel).
Para el nodo matriz con IP dinámica se recomienda Linux con `systemd`; en Windows
use WSL2 o un contenedor/servicio equivalente para el actualizador DDNS.

```bash
git clone <repo> /opt/urbanti
cd /opt/urbanti

cp deploy/prod.env.example deploy/.env.prod
chmod 600 deploy/.env.prod
```

Genere secretos reales (nunca reutilice los valores de prueba de `.env.example`):

```bash
openssl rand -base64 48   # POSTGRES_PASSWORD / POWERSYNC_REPLICATION_PASSWORD
openssl rand -base64 48   # JWT_SECRET (>= 32 caracteres)
openssl rand -base64 48   # QR_SIGNING_SECRET (>= 32 caracteres)
# base64url del MISMO JWT_SECRET para PowerSync:
node -e "console.log(Buffer.from(process.env.JWT_SECRET,'utf8').toString('base64url'))"
```

Edite `deploy/.env.prod` y complete:

- `URBANTI_DOMAIN`: dominio o subdominio DDNS (por ejemplo `urbanti.duckdns.org`).
- `ACME_EMAIL`: correo para avisos de Let's Encrypt.
- `POSTGRES_PASSWORD`, `JWT_SECRET`, `QR_SIGNING_SECRET`,
  `POWERSYNC_REPLICATION_PASSWORD`, `POWERSYNC_JWT_SECRET_B64URL`.
- `POWERSYNC_IMAGE`: fije una etiqueta/versión probada en lugar de `latest`
  antes de llevar el nodo a producción.
- `BRANCH_API_KEYS` (opcional, sección 5).

`deploy/.env.prod` está ignorado por git; no lo versione ni lo copie a respaldos
compartidos. El compose de producción **no** ejecuta el seed demo: para un piloto
controlado puede ejecutarse una sola vez con
`docker compose --env-file deploy/.env.prod -f deploy/docker-compose.prod.yml run --rm api node dist/seed.js`
y después cambiarse los PIN demo.

---

## 2. Topología A: Cloud VPS con TLS automático (Caddy)

1. Apunte el registro DNS `A`/`AAAA` de `URBANTI_DOMAIN` a la IP del VPS (si usa
   Cloudflare, deje el proxy en "DNS only" para que Caddy obtenga el certificado
   por HTTP-01, o use DNS-01).
2. Abra en el firewall solo `22/tcp` (restringido), `80/tcp`, `443/tcp` y
   `443/udp`. No publique `5432`, `3000`, `8080` ni `8081`.
3. Levante el stack desde la raíz del repositorio:

```bash
docker compose --env-file deploy/.env.prod -f deploy/docker-compose.prod.yml up -d --build
docker compose --env-file deploy/.env.prod -f deploy/docker-compose.prod.yml ps
```

4. Verifique:

```bash
curl -fsS https://$URBANTI_DOMAIN/api/health
curl -fsS https://$URBANTI_DOMAIN/api/ready
curl -fsS -I https://$URBANTI_DOMAIN/
curl -fsS https://$URBANTI_DOMAIN/powersync/probes/liveness
```

Caddy obtiene y renueva automáticamente el certificado TLS (volúmenes
`caddy_data` y `caddy_config`) y aplica HSTS, `X-Content-Type-Options`,
`X-Frame-Options`, `Referrer-Policy` y `Cross-Origin-Resource-Policy`.

Servicios y rutas publicadas:

| Ruta | Destino interno | Uso |
| --- | --- | --- |
| `https://<dominio>/` | `web:80` | PWA estática (`UrbanTi Control` / portal) |
| `https://<dominio>/api/health`, `/api/ready` | `api:3000/health`, `/ready` | Healthchecks del contrato PWA |
| `https://<dominio>/api/*` | `api:3000` | `/api/auth/*`, `/api/sync/*` |
| `https://<dominio>/powersync/*` | `powersync:8080` (sin prefijo) | Endpoint PowerSync para terminales |

---

## 3. Topología B: Nodo matriz con DDNS + TLS

El nodo matriz es el mismo stack de `deploy/docker-compose.prod.yml`, pero el
nombre DNS se actualiza cuando cambia la IP pública del cliente.

### 3.1 DuckDNS (recomendado para pilotos)

1. Cree un subdominio en DuckDNS (por ejemplo `urbanti-matriz.duckdns.org`) y
   copie su token.
2. Redirija en el router únicamente `80/tcp` y `443/tcp` (y `443/udp` si desea
   HTTP/3) hacia el host del stack. No reenvíe `5432`, `3000`, `8080` ni `8081`.
3. Configure el actualizador:

```bash
sudo mkdir -p /etc/urbanti
sudo cp deploy/ddns/ddns.env.example /etc/urbanti/ddns.env
sudo chmod 600 /etc/urbanti/ddns.env
sudo editor /etc/urbanti/ddns.env   # DUCKDNS_DOMAIN y DUCKDNS_TOKEN

sudo cp deploy/ddns/update-duckdns.sh /opt/urbanti/deploy/ddns/update-duckdns.sh
sudo chmod 755 /opt/urbanti/deploy/ddns/update-duckdns.sh
sudo cp deploy/ddns/urbanti-ddns.service /etc/systemd/system/
sudo cp deploy/ddns/urbanti-ddns.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now urbanti-ddns.timer
sudo systemctl start urbanti-ddns.service
systemctl list-timers urbanti-ddns.timer
```

El script `update-duckdns.sh` lee la configuración con `chmod 600`, no usa
`set -x` y nunca imprime el token ni la URL completa de actualización. Ajuste
`IPV4_URL` si prefiere otra fuente de IP pública. El timer refresca cada 5 minutos
y en cada arranque.

4. En `deploy/.env.prod` use `URBANTI_DOMAIN=urbanti-matriz.duckdns.org` y
   levante el stack con el comando de la topología A. Caddy valida el reto
   HTTP-01 a través del puerto 80 reenviado y emite el certificado TLS; si el
   puerto 80 no puede abrirse, use Cloudflare Tunnel (3.3) o DNS-01.

### 3.2 Nginx con certificados propios (alternativa)

Use `deploy/nginx/urbanti.conf`: reemplace `urbanti.example.com` por su dominio
DDNS, monte los certificados de `certbot` (`/etc/letsencrypt/live/...`) y el
archivo de configuración en un contenedor/instalación Nginx conectada a la red
`backend` de Compose. El archivo ya incluye la redirección 80→443, HSTS,
cabeceras de seguridad, `client_max_body_size 128k`, los rewrites de
`/api/health` y `/api/ready`, el proxy de `/api/` y `/powersync/` (con soporte
WebSocket y timeout largo) y los comentarios para mTLS.

### 3.3 Cloudflare Tunnel (matriz sin IP pública ni puertos abiertos)

Use `deploy/cloudflare-tunnel.yml` con `cloudflared`:

```bash
cloudflared tunnel create urbanti-matriz
cloudflared tunnel route dns urbanti-matriz app.example.com
cloudflared tunnel route dns urbanti-matriz api.example.com
cloudflared tunnel route dns urbanti-matriz sync.example.com
cloudflared tunnel --config deploy/cloudflare-tunnel.yml run urbanti-matriz
```

Cloudflare termina TLS y el túnel llega a `web:80`, `api:3000` y
`powersync:8080` por la red de Compose. Configure en el tenant:

- `tenants.sync_endpoint_url = https://api.example.com`
- Endpoint PowerSync de terminales: `https://sync.example.com`
- PWA: `https://app.example.com`

No publique el puerto de PostgreSQL ni el de PowerSync en el host.

---

## 4. Endpoints para terminales y JWT

La API emite JWT HS256 con los claims `sub`, `tid`, `tenant_id`, `role`,
`terminalId`, `jti`, `iat` y `exp`. PowerSync valida el mismo token con
`PS_JWT_SECRET_B64URL` (mismo `JWT_SECRET` en base64url) y aplica
`auth.parameter('tenant_id')` en `powersync/sync-rules.yaml`; un terminal nunca
puede pedir datos de otro tenant manipulando parámetros locales.

En cada terminal:

1. Configure `tenants.sync_endpoint_url` con la URL HTTPS del nodo (Cloud o DDNS),
   por ejemplo `https://urbanti.duckdns.org` (la API se consume bajo `/api/*`).
2. El endpoint PowerSync es la misma base + `/powersync`.
3. El cliente acepta solo `http:` o `https:`; en producción use siempre HTTPS.
4. El sync sube boletos `POS_OFFLINE` por `PUT /api/sync/tickets` y descarga
   cambios por `GET /api/sync/changes`; PowerSync replica las 13 tablas del
   tenant para disponibilidad por tramos entre sucursales.

La API ejecuta al arrancar `node dist/migrate.js && node dist/replication.js &&
exec node dist/server.js`: aplica migraciones Drizzle, verifica
`wal_level=logical` y crea/actualiza `powersync_role` y la publicación `powersync`
sobre las 13 tablas. Los datos de negocio y el bucket storage de PowerSync usan
bases separadas (`urbanti` y `urbanti_storage`).

---

## 5. API Keys por sucursal (opcional) y mTLS

### 5.1 `BRANCH_API_KEYS`

La API soporta un segundo factor opcional para `/api/sync/*` (upload, mutaciones
y changes). El JWT sigue siendo obligatorio; además, si `BRANCH_API_KEYS` está
definido, cada petición debe enviar `X-Branch-Api-Key` con la clave registrada
para el `terminalId` del JWT.

- Formato: `SUC-01=<clave>,SUC-02=<clave>` (código de terminal `[A-Z0-9][A-Z0-9-]{1,11}`,
  clave de 16–128 caracteres `[A-Za-z0-9._~-]`; sin sucursales duplicadas).
- La comparación se hace en tiempo constante y ni la configuración ni los errores
  devuelven la clave.
- Respuesta si falta o no coincide: `401 AUTH_API_KEY_INVALID` con
  `WWW-Authenticate: BranchApiKey`.
- En el terminal, configure la misma clave mediante `VITE_BRANCH_API_KEY` (build
  de escritorio) o en `localStorage['urbanti.branch-api-key.v1']`. **No** la
  incruste en una PWA pública; para el portal público use HTTPS + mTLS o deje la
  clave solo para terminales de taquilla.
- Rotación: actualice `BRANCH_API_KEYS` y reinicie `api`; actualice la terminal
  antes de retirar la clave anterior de la lista. Si se deja vacío, el middleware
  queda desactivado (útil en desarrollo o detrás de mTLS).
- Pruebas: `apps/api-server/tests/branch-api-key.test.ts` y `config.test.ts`.

### 5.2 mTLS por sucursal (opcional)

Los archivos `deploy/Caddyfile` y `deploy/nginx/urbanti.conf` incluyen bloques
comentados para exigir certificados de cliente emitidos por una CA privada:

1. Genere una CA privada y un certificado por sucursal (por ejemplo con `openssl`
   o `step-ca`), fuera del repositorio.
2. Monte `branches-ca.pem` en el proxy y descomente `client_auth` (Caddy) o
   `ssl_client_certificate`/`ssl_verify_client` (Nginx).
3. Instale el certificado y la llave de cliente en cada terminal de taquilla.
4. mTLS y API key pueden combinarse; si usa mTLS en todas las terminales puede
   dejar `BRANCH_API_KEYS` vacío.

---

## 6. Operación, respaldos y solución de problemas

- **Estado:** el volumen `urbanti_prod_pgdata` guarda PostgreSQL; `caddy_data`
  guarda certificados. Respalde ambos (o al menos `pg_dump` de `urbanti` y
  `urbanti_storage`) con una política 3-2-1 y pruebe la restauración.
- **Backup lógico de PostgreSQL:**

```bash
docker compose --env-file deploy/.env.prod -f deploy/docker-compose.prod.yml exec -T postgres \
  pg_dump -U urbanti -Fc urbanti > urbanti-$(date +%F).dump
docker compose --env-file deploy/.env.prod -f deploy/docker-compose.prod.yml exec -T postgres \
  pg_dump -U urbanti -Fc urbanti_storage > urbanti-storage-$(date +%F).dump
```

- **Restauración:** detenga `api` y `powersync`, restaure ambos dumps con
  `pg_restore --clean --if-exists` y vuelva a levantar el stack.
- **Logs:** `docker compose --env-file deploy/.env.prod -f deploy/docker-compose.prod.yml logs -f api powersync proxy`.
- **Healthchecks:** `api` usa `/ready`; `powersync` usa `/probes/liveness`;
  `postgres` usa `pg_isready`; el proxy espera a que los tres estén sanos.
- **Renovación TLS:** Caddy renueva automáticamente; en Nginx renueve con
  `certbot renew` y recargue Nginx.
- **No exponer:** los puertos internos `3000`, `5432`, `8080`; el compose de
  producción no los publica. Tampoco publique `deploy/.env.prod`.
- **Terminales offline:** si el nodo no está accesible, el POS sigue vendiendo y
  el outbox reenvía al recuperar conexión; el conflicto POS–POS se resuelve por
  marca de tiempo verificada (gana el más antiguo, el más nuevo se reasigna o
  pasa a `REQUIRES_REASSIGNMENT` con auditoría).

---

## 7. Checklist de puesta en producción

- [ ] Secretos aleatorios únicos en `deploy/.env.prod` (`chmod 600`), sin valores de ejemplo.
- [ ] `POWERSYNC_JWT_SECRET_B64URL` corresponde exactamente al `JWT_SECRET` de la API.
- [ ] DNS/DDNS apunta al host correcto y solo están abiertos `80/443` (o túnel saliente).
- [ ] `https://<dominio>/api/health`, `/api/ready`, `/` y `/powersync/probes/liveness` responden.
- [ ] Certificado TLS válido y cabeceras de seguridad presentes (HSTS, `nosniff`, `X-Frame-Options`).
- [ ] PowerSync replica las 13 tablas y el tenant solo ve su `tenant_id`.
- [ ] `BRANCH_API_KEYS` y/o mTLS configurados para terminales; claves no incluidas en la PWA pública.
- [ ] Migraciones y `db:replication` ejecutadas; no se ejecutó el seed demo en producción.
- [ ] Respaldo de PostgreSQL probado (restauración verificada) y monitoreo de disco/logs activo.
- [ ] Hora del host sincronizada por NTP (marcas de tiempo POS–POS y JWT dependen de reloj correcto).
- [ ] Prueba de extremo a extremo desde una terminal real: login, venta offline, sync y consulta de disponibilidad por tramos.
