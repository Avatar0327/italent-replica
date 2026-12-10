/**
 * BE-11e-2 第 2 轮 P2-9（§5.7 / §8.4 步骤④）：整支编制按 E 的行政树深度自底向上结束，结束版本从原始版本复制字段
 * （local 方案的 NULL 含下级额度保持 NULL），按结束日 as-of 版本判幂等。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld, type EstWorld } from './AC-OA-11e-support.js';
import { E } from './AC-OA-exec-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const LOCAL = 1_100_000_000;

/** 确定性父子：同级建两个部门，再把 UUID 大的挪到 UUID 小的下面（E 之前生效），父 UUID 必小于子（第 3 轮 P3）。 */
async function orderedPair(w: EstWorld) {
  const ids = [await w.orgOn('本级甲', w.src, '2020-01-01'), await w.orgOn('本级乙', w.src, '2020-01-01')];
  const [parent, child] = ids.sort() as [string, string];
  const moved = await w.patchOrg(child, {
    effectiveDate: '2026-01-01',
    addEmployment: false,
    parents: { admin: { parentId: parent } },
  });
  expect(moved.status, await moved.clone().text()).toBe(200);
  return { parent, child };
}

it('P2-9 父 UUID 小于子、父子各 11 亿本级额度（local 方案）：先结束子再结束父，整组成功，含下级值保持 NULL', async () => {
  const w = await estWorld(testDb().db, 'e2r2-bottom-up', { maintenanceMode: 'local' });
  const { parent, child } = await orderedPair(w);
  const parentCap = await w.capacity(parent, LOCAL, { inclusiveCapacity: undefined });
  const childCap = await w.capacity(child, LOCAL, { inclusiveCapacity: undefined });
  expect((await w.addItem(w.view.id, w.stop(parent))).status).toBe(201);
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect(await w.orgAt(parent)).toMatchObject({ enabled: false });
  // 同一组事务内按插入语句的命令号 cmin 排出写入顺序（ctid 受空闲空间影响，不是插入序）
  const order = await w.inTenant(async (tx) =>
    resultRows<{ object_id: string }>(
      await tx.execute(sql`SELECT object_id FROM audit_events
        WHERE action = 'establishment.capacity.end' ORDER BY cmin::text::bigint`),
    ),
  );
  expect(order.map((row) => row.object_id)).toEqual([childCap.id, parentCap.id]);
  const ended = await w.ended([parent, child]);
  expect(ended.map((row) => row.org_id).sort()).toEqual([parent, child].sort());
  for (const row of ended) {
    expect(row.local_capacity).toBe(LOCAL);
    expect(row.inclusive_capacity).toBeNull();
  }
});

it('P2-9 结束日 as-of 版本判幂等：对象在 E 之后另有一条 ended 版本时，不得当作“已结束”跳过', async () => {
  const w = await estWorld(testDb().db, 'e2r2-asof-idem');
  const { id } = await w.capacity(w.src, 3, { inclusiveCapacity: 5 });
  expect((await w.addItem(w.view.id, w.stop(w.src))).status).toBe(201);
  await w.approve();
  // 审批后另有人在 E 之后追加一版并结束它：as-of E 的版本仍是未结束的 V1，不是“已结束”
  await w.inTenant((tx) =>
    tx.execute(sql`INSERT INTO establishment_versions(tenant_id, object_id, version_no, start_date, local_capacity,
        inclusive_capacity, ended)
      SELECT tenant_id, object_id, 2, ${E}::date + 30, local_capacity, inclusive_capacity, true
      FROM establishment_versions WHERE object_id = ${id}::uuid AND version_no = 1`),
  );
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect(JSON.stringify([...(await w.outcomes(w.view.id)).values()])).toContain('EST_FUTURE_VERSION_EXISTS');
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: true });
});
