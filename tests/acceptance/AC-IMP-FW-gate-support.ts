import { AsyncLocalStorage } from 'node:async_hooks';
import { sql, withTenant, type Db } from '@italent/db';
import { testDbMode } from '@italent/testkit';
import { expect, vi } from 'vitest';
import { asUuid, lockKey } from '../../apps/api/src/advisory-lock.js';
import { settledOrBlocked, withHeldLock } from './support/pg-interleave.js';

export const exclusive = (tenantId: string) =>
  sql`SELECT pg_advisory_xact_lock(${lockKey(asUuid(tenantId), ':tenant_init_gate')})`;

// PGlite 单连接和 PG 都记录实际 SQL。PG 另起事务持排他锁，确认请求的等待点和释放后的结果。
export async function underGate<T>(
  db: Db,
  tenantId: string,
  path: 'create' | 'link' | 'employeeFirst',
  run: () => Promise<T>,
) {
  const creates = path === 'create';
  const dialect = Reflect.get(db, 'dialect') as { sqlToQuery: (query: unknown) => { sql: string; params: unknown[] } };
  type Query = ReturnType<typeof dialect.sqlToQuery>;
  const local = new AsyncLocalStorage<Query[]>();
  const transactions: Query[][] = [];
  const transaction = db.transaction.bind(db);
  const txSpy = vi.spyOn(db, 'transaction').mockImplementation((fn, config) =>
    transaction((tx) => {
      const queries: Query[] = [];
      transactions.push(queries);
      return local.run(queries, () => fn(tx));
    }, config),
  );
  const compile = dialect.sqlToQuery.bind(dialect);
  const trace = vi.spyOn(dialect, 'sqlToQuery').mockImplementation((...args) => {
    const q = compile(...args);
    local.getStore()?.push(q);
    return q;
  });
  try {
    const result =
      testDbMode() === 'pglite'
        ? await run()
        : await withHeldLock(
            {
              run: (fn) => withTenant(db, tenantId, fn),
              take: (tx) => tx.execute(exclusive(tenantId)),
            },
            async (lock) => {
              const request = lock.track(run());
              expect(await settledOrBlocked(db, request, 1)).toBe(creates ? 'blocked' : 'settled');
              if (creates) {
                const waiting = await db.execute(sql`SELECT mode FROM pg_locks WHERE locktype='advisory' AND NOT granted
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`);
                expect(Array.from(waiting as unknown as { mode: string }[])).toEqual([{ mode: 'ShareLock' }]);
              }
              await lock.release();
              return request;
            },
          );
    if (path === 'employeeFirst') {
      const writes = transactions
        .map((qs) => qs.map((q) => q.sql.replaceAll('"', '').replace(/\s+/g, ' ').toLowerCase()))
        .filter((lines) => lines.some((line) => line.includes('insert into org_versions')));
      expect(writes).toHaveLength(1);
      const lines = writes[0]!;
      const employee = lines.findIndex(
        (line) => line.includes('from employment_employees') && line.includes('for no key update'),
      );
      const org = lines.findIndex((line) => line.includes('from org_settings') && line.includes('for update'));
      expect(employee).toBeGreaterThanOrEqual(0);
      expect(org).toBeGreaterThan(employee);
      expect(
        lines.some(
          (line) => line.includes('insert into employment_records') || line.includes('insert into employment_timeline'),
        ),
      ).toBe(true);
    }
    const queries = transactions.flat();
    const gates = queries.flatMap((q, i) =>
      q.sql.includes('pg_advisory_xact_lock_shared') && q.params.includes(':tenant_init_gate') ? [i] : [],
    );
    expect(gates).toHaveLength(creates ? 1 : 0);
    for (const i of gates) {
      expect(queries[i]!.params).toContain(tenantId);
      expect(queries[i - 1]?.sql).toMatch(/^SET LOCAL ROLE app_user/i);
    }
    return result;
  } finally {
    trace.mockRestore();
    txSpy.mockRestore();
  }
}
