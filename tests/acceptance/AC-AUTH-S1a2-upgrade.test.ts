/**
 * B-01 S1a-2 升级（DEC-913、设计 §5.5.2）：旧结构库上造数后升级，回填结果必须等于按源表重算的结果，
 * 且回填与触发器在同一迁移内启用——升级完成后的第一笔变更就被维护，没有“回填后、触发器前”的空窗。
 */
import { setTenantStatus, sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import {
  expectConsistent,
  makeOperator,
  member,
  newTenant,
  newUser,
  rowsOf,
  stateOf,
  truth,
} from './support/auth-s1a.js';
import { cmd } from './support/tenant-api.js';

const database = useTestDb({ migrateBefore: '_b01_s1a1_auth_tables' });
const check = (actual: unknown, expected: unknown) => expect(actual).toEqual(expected);

it('AC-AUTH-S1a2-06：升级回填 = 源表重算（active/停用/恢复隔离租户、active/revoked 成员、多租户、运营、无关账号）', async () => {
  const { db } = database();
  const [live, other, parked, quarantined] = [
    await newTenant(db),
    await newTenant(db),
    await newTenant(db),
    await newTenant(db),
  ];
  const [both, onlyRevoked, inParked, inQuarantine, operator, bare] = [
    await newUser(db),
    await newUser(db),
    await newUser(db),
    await newUser(db),
    await newUser(db),
    await newUser(db),
  ];
  await member(db, live.id, both.id);
  await member(db, other.id, both.id);
  await member(db, live.id, onlyRevoked.id);
  // 旧结构库上造“已撤销”成员：直接改状态，不走会调用新取锁函数的撤销入口（该函数随本迁移才存在）
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.tenant_id', ${live.id}, true)`);
    await tx.execute(
      sql`UPDATE tenant_memberships SET status = 'revoked', revision = revision + 1
        WHERE tenant_id = ${live.id} AND user_id = ${onlyRevoked.id}`,
    );
  });
  await member(db, parked.id, inParked.id);
  await member(db, quarantined.id, inQuarantine.id);
  await member(db, live.id, operator.id);
  await makeOperator(db, operator.id);
  for (const [tenant, status] of [
    [parked, 'suspended'],
    [quarantined, 'restoring'],
  ] as const)
    await setTenantStatus(db, { tenantId: tenant.id, status, expectedRevision: tenant.revision }, cmd());
  const accounts = [both, onlyRevoked, inParked, inQuarantine, operator, bare];
  const expected = await Promise.all(accounts.map((u) => truth(db, u.id)));
  expect(expected.map((e) => e.usable)).toEqual([2, 0, 0, 0, 1, 0]); // 夹具自检：覆盖了各类来源

  await database().migrate();

  const got = await Promise.all(accounts.map((u) => stateOf(db, u.id)));
  expect(got.map((s) => ({ usable: s?.usable, operator: s?.operator }))).toEqual(expected);
  expect(got.map((s) => s?.epoch)).toEqual(accounts.map(() => '0'));
  const missing = rowsOf<{ n: number }>(
    await db.execute(sql`SELECT count(*)::int AS n FROM users u
      WHERE NOT EXISTS (SELECT 1 FROM auth_account_state s WHERE s.user_id = u.id)`),
  );
  expect(missing[0]?.n).toBe(0);
});

it('AC-AUTH-S1a2-07：升级后触发器立即生效（账号、成员、租户状态、运营登记的第一笔变更就被维护）', async () => {
  const { db } = database();
  await database().migrate(); // 幂等：单独运行本用例时共享库仍停在 0260，先升级再写第一笔数据
  const [tenant, user] = [await newTenant(db), await newUser(db)];
  expect(await stateOf(db, user.id)).toEqual({ epoch: '0', usable: 0, operator: false });
  const created = await member(db, tenant.id, user.id);
  expect((await stateOf(db, user.id))?.usable).toBe(1);
  await setTenantStatus(db, { tenantId: tenant.id, status: 'suspended', expectedRevision: tenant.revision }, cmd());
  expect((await stateOf(db, user.id))?.usable).toBe(0);
  await makeOperator(db, user.id);
  await expectConsistent(db, user.id, check);
  expect(created.revision).toBeGreaterThan(0);
});
