import { describe, expect, it, vi } from 'vitest';
import type { PostgresDatabase } from '../src/db/client';
import { isTransientPostgresError, withTransientRetry } from '../src/db/transient-retry';
import { createPostgresUnitOfWork } from '../src/db/unit-of-work';

function pgError(code: string): Error & { code: string } {
  return Object.assign(new Error(`pg ${code}`), { code });
}

describe('withTransientRetry', () => {
  it('retries serialization, deadlock and lock-timeout errors with exponential backoff', async () => {
    const delays: number[] = [];
    let attempts = 0;

    const result = await withTransientRetry(
      async () => {
        attempts += 1;
        if (attempts === 1) throw pgError('40001');
        if (attempts === 2) throw pgError('40P01');
        if (attempts === 3) throw pgError('55P03');
        return 'ok';
      },
      {
        maxAttempts: 4,
        baseDelayMs: 10,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );

    expect(result).toBe('ok');
    expect(attempts).toBe(4);
    expect(delays).toEqual([10, 20, 40]);
  });

  it('rethrows immediately when the error is not transient', async () => {
    const operation = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(pgError('23505'))
      .mockResolvedValue('never');

    await expect(
      withTransientRetry(operation, { sleep: async () => undefined }),
    ).rejects.toMatchObject({ code: '23505' });
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('rethrows the last transient error after exhausting attempts', async () => {
    const operation = vi.fn<() => Promise<string>>().mockRejectedValue(pgError('40001'));
    await expect(
      withTransientRetry(operation, { maxAttempts: 3, sleep: async () => undefined }),
    ).rejects.toMatchObject({ code: '40001' });
    expect(operation).toHaveBeenCalledTimes(3);
  });

  it('does not retry non-PostgreSQL errors', async () => {
    expect(isTransientPostgresError(new Error('network down'))).toBe(false);
    expect(isTransientPostgresError(pgError('40001'))).toBe(true);
    expect(isTransientPostgresError({ cause: pgError('40P01') })).toBe(true);
  });
});

describe('createPostgresUnitOfWork', () => {
  it('applies bounded lock and statement timeouts with SET LOCAL semantics on every transaction', async () => {
    const executed: unknown[] = [];
    let transactionCalls = 0;
    const fakeDb = {
      transaction: async (work: (tx: unknown) => Promise<unknown>) => {
        transactionCalls += 1;
        return work({
          execute: async (statement: unknown) => {
            executed.push(statement);
          },
          select: () => {
            throw new Error('unused in this test');
          },
        });
      },
    } as unknown as PostgresDatabase;

    const uow = createPostgresUnitOfWork(fakeDb, { lockTimeoutMs: 1_500, statementTimeoutMs: 7_000 });
    const result = await uow.transaction(async () => 'done');
    expect(result).toBe('done');
    expect(transactionCalls).toBe(1);
    expect(executed).toHaveLength(1);
    const serialized = JSON.stringify(executed[0]);
    expect(serialized).toContain('set_config');
    expect(serialized).toContain('lock_timeout');
    expect(serialized).toContain('1500ms');
    expect(serialized).toContain('statement_timeout');
    expect(serialized).toContain('7000ms');
  });

  it('retries the whole transaction when PostgreSQL reports a serialization failure', async () => {
    let attempts = 0;
    const fakeDb = {
      transaction: async (work: (tx: unknown) => Promise<unknown>) => {
        attempts += 1;
        if (attempts < 3) throw pgError('40001');
        return work({
          execute: async () => undefined,
        });
      },
    } as unknown as PostgresDatabase;

    const uow = createPostgresUnitOfWork(fakeDb, {
      retry: { maxAttempts: 3, baseDelayMs: 0, sleep: async () => undefined },
    });
    await expect(uow.transaction(async () => 'committed')).resolves.toBe('committed');
    expect(attempts).toBe(3);
  });
});
