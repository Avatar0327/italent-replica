import { randomUUID } from 'node:crypto';
import { pgErrorCode, sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { newTenant, rowsOf } from './support/auth-s1a.js';
import { migrateThrough } from './support/auth-upgrade.js';

const database = useTestDb({ migrateBefore: '_f783a_rehire_lock' });

it('U1 保留存量任务，两个函数各只改变邮箱命中账号的锁，权限和环境原样保留', async () => {
  const { db, migrate } = database();
  const { id: tenant } = await newTenant(db);
  const run = randomUUID();
  const before = await withTenant(db, tenant, (tx) =>
    tx.execute(sql`
    INSERT INTO succession_calc_runs(id,tenant_id,kind,trigger,idempotency_key,request_hash,command_id,business_date)
    VALUES(${run},${tenant},'org_stats','manual',${run},'synthetic',${run},'2026-10-11') RETURNING *`),
  );
  expect(rowsOf(before)[0]).not.toHaveProperty('consecutive_conflicts');
  const definition = async (signature: string) =>
    rowsOf<{ body: string }>(
      await db.execute(sql`SELECT pg_get_functiondef(oid) body,proowner,prosecdef,proconfig,proacl::text
      FROM pg_proc WHERE oid=${signature}::regprocedure`),
    )[0]!;
  const changes = [
    {
      signature: 'tenant_provision_account(text,text,uuid,text)',
      from: 'WHERE u.email = normalized FOR SHARE;',
      to: 'WHERE u.email = normalized FOR NO KEY UPDATE;',
    },
    {
      signature: 'auth_hold_tenant(uuid,bigint,timestamptz,uuid,text)',
      from: 'IF uid = p_update THEN',
      to: 'IF uid = p_update OR (p_email IS NOT NULL AND uid = target) THEN',
    },
  ];
  const previous = await Promise.all(changes.map((change) => definition(change.signature)));
  await migrateThrough(migrate, '_f783a_rehire_lock');
  for (const [index, change] of changes.entries()) {
    const old = previous[index]!;
    expect(old.body.split(change.from)).toHaveLength(2);
    expect(await definition(change.signature)).toEqual({ ...old, body: old.body.replace(change.from, change.to) });
  }
  const after = await withTenant(db, tenant, (tx) =>
    tx.execute(sql`SELECT * FROM succession_calc_runs WHERE id=${run}`),
  );
  expect(rowsOf(after)).toEqual([{ ...rowsOf<object>(before)[0], consecutive_conflicts: 0 }]);
  await expect(
    withTenant(db, tenant, (tx) =>
      tx.execute(sql`UPDATE succession_calc_runs
    SET consecutive_conflicts=-1 WHERE id=${run}`),
    ),
  ).rejects.toSatisfy((error: unknown) => pgErrorCode(error) === '23514');
});
