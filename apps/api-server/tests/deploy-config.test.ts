import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../../../', import.meta.url));

function read(relativePath: string): string {
  return readFileSync(join(root, relativePath), 'utf8');
}

interface ComposeService {
  image?: string;
  build?: { context?: string; target?: string };
  command?: string[] | string;
  environment?: Record<string, string>;
  expose?: string[];
  ports?: string[];
  volumes?: string[];
  depends_on?: Record<string, unknown>;
}

interface ComposeFile {
  services?: Record<string, ComposeService>;
}

function commandText(command: string[] | string | undefined): string {
  return Array.isArray(command) ? command.join(' ') : (command ?? '');
}

describe('deploy/ production artifacts (Cloud VPS and matriz DDNS + TLS)', () => {
  it('keeps PostgreSQL, API and PowerSync internal and publishes only the TLS proxy', () => {
    const compose = parse(read('deploy/docker-compose.prod.yml')) as ComposeFile;
    const services = compose.services ?? {};
    expect(Object.keys(services).sort()).toEqual(['api', 'postgres', 'powersync', 'proxy', 'web']);

    for (const internal of ['postgres', 'api', 'powersync', 'web']) {
      expect(services[internal]?.ports, `${internal} must not publish host ports`).toBeUndefined();
    }
    for (const exposed of ['api', 'powersync', 'web']) {
      expect(services[exposed]?.expose?.length ?? 0, `${exposed} must expose internal ports`).toBeGreaterThan(0);
    }
    expect(services.postgres?.expose).toBeUndefined();
    expect(services.proxy?.ports).toEqual(['80:80', '443:443', '443:443/udp']);
    expect(services.proxy?.image).toMatch(/^caddy:2\./);
    expect(services.proxy?.volumes).toEqual(
      expect.arrayContaining(['./Caddyfile:/etc/caddy/Caddyfile:ro']),
    );

    const postgresCommand = commandText(services.postgres?.command);
    expect(postgresCommand).toContain('wal_level=logical');
    expect(postgresCommand).toContain('max_wal_senders=10');
    expect(postgresCommand).toContain('max_replication_slots=10');
    expect(services.postgres?.volumes).toEqual(
      expect.arrayContaining([
        '../docker/postgres/init/10_create_storage.sql:/docker-entrypoint-initdb.d/10_create_storage.sql:ro',
      ]),
    );

    const apiCommand = commandText(services.api?.command);
    expect(apiCommand).toContain('dist/migrate.js');
    expect(apiCommand).toContain('dist/replication.js');
    expect(apiCommand).toContain('dist/server.js');
    expect(apiCommand).not.toContain('dist/seed.js');
    expect(services.api?.environment?.BRANCH_API_KEYS).toBe('${BRANCH_API_KEYS:-}');
    for (const secretVar of ['POSTGRES_PASSWORD', 'JWT_SECRET', 'QR_SIGNING_SECRET', 'POWERSYNC_REPLICATION_PASSWORD']) {
      const serialized = JSON.stringify(services.api?.environment ?? {});
      expect(serialized).toContain(`\${${secretVar}:?`);
    }
    expect(JSON.stringify(services.powersync?.environment ?? {})).toContain('${POWERSYNC_JWT_SECRET_B64URL:?');
    expect(services.powersync?.volumes).toEqual(
      expect.arrayContaining([
        '../powersync/service.yaml:/config/service.yaml:ro',
        '../powersync/sync-rules.yaml:/config/sync-rules.yaml:ro',
      ]),
    );

    // Local E2E compose passes the optional per-branch API keys through too.
    const localCompose = read('docker-compose.yml');
    expect(localCompose).toContain('BRANCH_API_KEYS: ${BRANCH_API_KEYS:-}');
  });

  it('configures Caddy with automatic HTTPS, security headers and health/sync/PowerSync routes', () => {
    const caddy = read('deploy/Caddyfile');
    expect(caddy).toContain('{$URBANTI_DOMAIN}');
    for (const header of [
      'Strict-Transport-Security',
      'X-Content-Type-Options',
      'X-Frame-Options',
      'Referrer-Policy',
      'Cross-Origin-Resource-Policy',
    ]) {
      expect(caddy).toContain(header);
    }
    expect(caddy).toMatch(/handle \/api\/health\s*\{\s*rewrite \* \/health\s*reverse_proxy api:3000/s);
    expect(caddy).toMatch(/handle \/api\/ready\s*\{\s*rewrite \* \/ready\s*reverse_proxy api:3000/s);
    expect(caddy).toMatch(/handle \/api\/\*\s*\{\s*reverse_proxy api:3000/s);
    expect(caddy).toMatch(/handle_path \/powersync\/\*\s*\{\s*reverse_proxy powersync:8080/s);
    expect(caddy).toMatch(/handle\s*\{\s*reverse_proxy web:80/s);
    expect(caddy).toContain('# tls {');
    expect(caddy).toContain('client_auth');
  });

  it('provides an Nginx TLS template with HTTPS redirect, proxies and optional mTLS hooks', () => {
    const nginx = read('deploy/nginx/urbanti.conf');
    expect(nginx).toContain('listen 443 ssl;');
    expect(nginx).toContain('return 301 https://$host$request_uri;');
    expect(nginx).toContain('ssl_protocols TLSv1.2 TLSv1.3;');
    expect(nginx).toContain('proxy_pass http://api:3000/health;');
    expect(nginx).toContain('proxy_pass http://api:3000/ready;');
    expect(nginx).toContain('proxy_pass http://api:3000;');
    expect(nginx).toContain('proxy_pass http://powersync:8080/;');
    expect(nginx).toContain('proxy_pass http://web:80;');
    expect(nginx).toContain('client_max_body_size 128k;');
    for (const header of [
      'Strict-Transport-Security',
      'X-Content-Type-Options',
      'X-Frame-Options',
      'Referrer-Policy',
      'Cross-Origin-Resource-Policy',
    ]) {
      expect(nginx).toContain(header);
    }
    expect(nginx).toContain('server_tokens off;');
    expect(nginx).toContain('# ssl_client_certificate');
    expect(nginx).toContain('# ssl_verify_client optional;');
  });

  it('defines a Cloudflare Tunnel ingress for app, API and PowerSync', () => {
    const tunnel = parse(read('deploy/cloudflare-tunnel.yml')) as {
      tunnel?: string;
      ingress?: Array<{ hostname?: string; service?: string }>;
    };
    expect(tunnel.tunnel).toBeTruthy();
    expect(tunnel.ingress).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ hostname: 'app.example.com', service: 'http://web:80' }),
        expect.objectContaining({ hostname: 'api.example.com', service: 'http://api:3000' }),
        expect.objectContaining({ hostname: 'sync.example.com', service: 'http://powersync:8080' }),
      ]),
    );
    expect(tunnel.ingress?.at(-1)?.service).toBe('http_status:404');
  });

  it('ships a hardened DuckDNS updater with systemd service and timer', () => {
    const script = read('deploy/ddns/update-duckdns.sh');
    expect(script.startsWith('#!/bin/sh')).toBe(true);
    expect(script).toContain('set -eu');
    expect(script).not.toContain('set -x');
    expect(script).toContain('DUCKDNS_DOMAIN');
    expect(script).toContain('DUCKDNS_TOKEN');
    expect(script).toContain('https://www.duckdns.org/update');
    expect(script).not.toMatch(/echo.*TOKEN/);
    expect(script).toContain('chmod 600');
    expect(script).toContain('/etc/urbanti/ddns.env');

    const service = read('deploy/ddns/urbanti-ddns.service');
    expect(service).toContain('EnvironmentFile=/etc/urbanti/ddns.env');
    expect(service).toContain('ExecStart=/opt/urbanti/deploy/ddns/update-duckdns.sh');
    expect(service).toContain('NoNewPrivileges=true');
    expect(service).toContain('PrivateTmp=true');
    expect(service).toContain('ProtectSystem=strict');

    const timer = read('deploy/ddns/urbanti-ddns.timer');
    expect(timer).toContain('OnUnitActiveSec=5min');
    expect(timer).toContain('Persistent=true');
    expect(timer).toContain('WantedBy=timers.target');

    const envExample = read('deploy/ddns/ddns.env.example');
    expect(envExample).toContain('DUCKDNS_DOMAIN=');
    expect(envExample).toContain('DUCKDNS_TOKEN=');
    expect(envExample).not.toContain('urbanti_local_test');
  });

  it('documents production secrets, endpoints and operations without shipping real credentials', () => {
    const envExample = read('deploy/prod.env.example');
    for (const variable of [
      'URBANTI_DOMAIN',
      'ACME_EMAIL',
      'POSTGRES_PASSWORD',
      'JWT_SECRET',
      'QR_SIGNING_SECRET',
      'POWERSYNC_JWT_SECRET_B64URL',
      'POWERSYNC_REPLICATION_PASSWORD',
      'POWERSYNC_IMAGE',
      'BRANCH_API_KEYS',
    ]) {
      expect(envExample).toContain(variable);
    }
    expect(envExample).toContain('change-me');
    expect(envExample).not.toContain('urbanti_local_test');
    expect(envExample).not.toContain('urbanti-local-jwt-secret');

    const readme = read('deploy/README.md');
    for (const topic of [
      'Cloud VPS',
      'DDNS',
      'DuckDNS',
      'Cloudflare Tunnel',
      'Caddy',
      'Nginx',
      'BRANCH_API_KEYS',
      'X-Branch-Api-Key',
      'mTLS',
      'powersync/probes/liveness',
      'tenants.sync_endpoint_url',
      'pg_dump',
      'checklist',
    ]) {
      expect(readme.toLowerCase()).toContain(topic.toLowerCase());
    }

    // API and root environment templates document the optional sync API key.
    expect(read('apps/api-server/.env.example')).toContain('BRANCH_API_KEYS');
    expect(read('.env.example')).toContain('BRANCH_API_KEYS');
  });
});
