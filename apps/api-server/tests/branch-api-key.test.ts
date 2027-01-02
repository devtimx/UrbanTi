import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { getAuthContext, requireBearerAuth, requireBranchApiKey } from '../src/auth/middleware';
import { createAccessTokenService } from '../src/auth/token-service';
import { createErrorHandler, requestContext } from '../src/http/problem-details';

const JWT_SECRET = 'test-jwt-secret-0123456789abcdef-0123456789';
const KEY_SUC_01 = 'branch-key-suc-01-0123456789abcdef';
const KEY_SUC_02 = 'branch-key-suc-02-0123456789abcdef';

const running: Array<{ baseUrl: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.close()));
});

async function startProbeApp(branchApiKeys: Readonly<Record<string, string>>) {
  const tokenService = createAccessTokenService({ secret: JWT_SECRET });
  const app = express();
  app.use(requestContext);
  app.get(
    '/probe',
    requireBearerAuth(tokenService),
    requireBranchApiKey(branchApiKeys),
    (_req, res) => {
      res.status(200).json({ terminalId: getAuthContext(res).terminalId });
    },
  );
  app.use(createErrorHandler({ error: () => undefined }));

  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.on('error', reject);
  });
  const { port } = server.address() as AddressInfo;
  const harness = {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
  running.push(harness);
  return { harness, tokenService };
}

async function probe(baseUrl: string, token: string, apiKey?: string) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (apiKey !== undefined) headers['x-branch-api-key'] = apiKey;
  const response = await fetch(`${baseUrl}/probe`, { headers });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Keep raw text so assertions can still inspect it.
  }
  return { status: response.status, headers: response.headers, body, text };
}

describe('requireBranchApiKey (optional per-branch API key)', () => {
  it('is a passthrough when no keys are configured', async () => {
    const { harness, tokenService } = await startProbeApp({});
    const token = await tokenService.issue({
      userId: 'user-1',
      tenantId: 'tenant-1',
      role: 'DISPATCHER',
      terminalId: 'CAJA-01',
    });

    const response = await probe(harness.baseUrl, token.token);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ terminalId: 'CAJA-01' });
  });

  it('requires a matching key for the authenticated terminal when configured', async () => {
    const keys = { 'SUC-01': KEY_SUC_01, 'SUC-02': KEY_SUC_02 };
    const { harness, tokenService } = await startProbeApp(keys);
    const suc01Token = await tokenService.issue({
      userId: 'user-1',
      tenantId: 'tenant-1',
      role: 'DISPATCHER',
      terminalId: 'SUC-01',
    });
    const suc03Token = await tokenService.issue({
      userId: 'user-1',
      tenantId: 'tenant-1',
      role: 'DISPATCHER',
      terminalId: 'SUC-03',
    });

    const missing = await probe(harness.baseUrl, suc01Token.token);
    expect(missing.status).toBe(401);
    expect(missing.body).toMatchObject({ code: 'AUTH_API_KEY_INVALID', status: 401 });
    expect(missing.headers.get('www-authenticate')).toBe('BranchApiKey');

    const wrong = await probe(harness.baseUrl, suc01Token.token, 'wrong-key-0123456789abcdef');
    expect(wrong.status).toBe(401);
    expect(wrong.body).toMatchObject({ code: 'AUTH_API_KEY_INVALID' });

    const otherBranchKey = await probe(harness.baseUrl, suc01Token.token, KEY_SUC_02);
    expect(otherBranchKey.status).toBe(401);
    expect(otherBranchKey.body).toMatchObject({ code: 'AUTH_API_KEY_INVALID' });

    const unconfiguredBranch = await probe(harness.baseUrl, suc03Token.token, KEY_SUC_01);
    expect(unconfiguredBranch.status).toBe(401);
    expect(unconfiguredBranch.body).toMatchObject({ code: 'AUTH_API_KEY_INVALID' });

    const ok = await probe(harness.baseUrl, suc01Token.token, KEY_SUC_01);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ terminalId: 'SUC-01' });

    for (const failure of [missing, wrong, otherBranchKey, unconfiguredBranch]) {
      expect(failure.text).not.toContain(KEY_SUC_01);
      expect(failure.text).not.toContain(KEY_SUC_02);
    }
  });
});
