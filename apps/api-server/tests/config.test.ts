import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';

describe('loadConfig', () => {
  it('uses safe defaults for local development', () => {
    expect(loadConfig({})).toEqual({
      nodeEnv: 'development',
      host: '127.0.0.1',
      port: 3000,
      databaseUrl: undefined,
    });
  });

  it('parses an explicit configuration', () => {
    const config = loadConfig({
      NODE_ENV: 'production',
      HOST: '0.0.0.0',
      PORT: '8080',
      DATABASE_URL: 'postgresql://urbanti:secret@db.internal:5432/urbanti',
    });
    expect(config).toEqual({
      nodeEnv: 'production',
      host: '0.0.0.0',
      port: 8080,
      databaseUrl: 'postgresql://urbanti:secret@db.internal:5432/urbanti',
    });
  });

  it('rejects out-of-range ports', () => {
    expect(() => loadConfig({ PORT: '70000' })).toThrow(/PORT/);
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(/PORT/);
  });

  it('requires DATABASE_URL in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/DATABASE_URL es obligatoria/);
  });

  it('rejects non-postgres URLs without echoing credentials', () => {
    const attempt = () =>
      loadConfig({ DATABASE_URL: 'http://admin:super-secret@example.com/db' });
    expect(attempt).toThrow(/DATABASE_URL debe ser una URL postgres/);
    try {
      attempt();
    } catch (error) {
      expect((error as Error).message).not.toContain('super-secret');
    }
  });
});
