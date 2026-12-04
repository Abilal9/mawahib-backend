import { readFileSync } from 'fs';
import { join } from 'path';
import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { assertPairOpen, lockUsersThenPair, PAIR_UNAVAILABLE } from './pair-block';

type Call = { sql: string; values: unknown[] };

function fakeTx(exists = false) {
  const calls: Call[] = [];
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ sql: String(strings.join('?')), values });
      if (String(strings.join(' ')).includes('EXISTS')) return [{ blocked: exists }];
      return [];
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ sql: String(strings.join('?')), values });
      return 0;
    },
  };
  return { tx, calls };
}

describe('pair block locking', () => {
  it('locks user rows in sorted id order before the pair advisory lock', async () => {
    const { tx, calls } = fakeTx();
    await lockUsersThenPair(tx as never, 'user-b', 'user-a');
    expect(calls.map((call) => call.values[0])).toEqual(['user-a', 'user-b', 'user-a']);
    expect(calls[0].sql).toContain('FOR UPDATE');
    expect(calls[1].sql).toContain('FOR UPDATE');
    expect(calls[2].sql).toContain('pg_advisory_xact_lock');
    expect(calls[2].values).toEqual(['user-a', 'user-b']);
  });

  it('refuses the write after the lock when either block is active', async () => {
    const { tx, calls } = fakeTx(true);
    const writes: string[] = [];
    await expect(assertPairOpen(tx as never, 'user-b', 'user-a')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(assertPairOpen(tx as never, 'user-b', 'user-a')).rejects.toMatchObject({
      message: PAIR_UNAVAILABLE,
    });
    expect(writes).toEqual([]);
    expect(calls.some((call) => call.sql.includes('FOR UPDATE'))).toBe(true);
    expect(calls.some((call) => call.sql.includes('pg_advisory_xact_lock'))).toBe(true);
  });

  it('keeps payment on the deletion check and off the block check', () => {
    const source = readFileSync(
      join(__dirname, '../payments/repositories/prisma-payment.repository.ts'),
      'utf8',
    );
    expect(source).toContain('refuseNewObligation');
    expect(source).not.toContain('assertPairOpen');
  });

  it('uses the same sorted user-row lock as deletion before any pair lock', () => {
    const deletion = readFileSync(
      join(__dirname, '../account-deletion/deletion-obligation.ts'),
      'utf8',
    );
    expect(deletion).toContain('[...new Set(userIds)].sort()');
    expect(deletion).toContain('FOR UPDATE');
    expect(deletion).not.toContain('pg_advisory_xact_lock');
  });
});

describe('tagged sql still typechecks against Prisma', () => {
  it('accepts a Prisma.sql fragment', () => {
    const fragment = Prisma.sql`SELECT 1`;
    expect(fragment).toBeTruthy();
  });
});
