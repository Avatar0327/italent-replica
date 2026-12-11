/** AC-OA-51 / AC-OA-52（切换后）：执行组内带编转人 + 结束整支编制，组末统一校验（R2-T08 §5.8 E2）。 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { loadAdjustmentHead, loadExecutionItems } from '../../apps/api/src/modules/org-adjustment/execution-groups.js';
import { withEstablishmentGroup } from '../../apps/api/src/modules/org-adjustment/executors/establishment-end.js';
import { transferExecutor } from '../../apps/api/src/modules/org-adjustment/executors/transfer.js';
import { estWorld } from './AC-OA-11e-support.js';
import { ALL } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const FINAL_LEVEL = '兄弟部门含下级编制之和超过上级可分配编制';

/** 仅含下级方案：A=源部门 2（直接下级 S 为 2）、B=10；负例时 B 挂在本级为空、含下级 10 的上级 G 下。 */
async function carriedWorld(label: string, underG: boolean) {
  const w = await estWorld(testDb().db, label, { maintenanceMode: 'inclusive' });
  const gId = underG ? await w.orgOn('编制上级G', w.b, '2020-01-01') : undefined;
  const target = await w.orgOn('带编目标B', gId ?? w.b, '2020-01-01');
  const inclusive = (orgId: string, n: number) => w.capacity(orgId, n, { localCapacity: undefined });
  await inclusive(w.src, 2);
  await inclusive(w.sub, 2);
  await inclusive(target, 10);
  if (gId) await inclusive(gId, 10);
  await w.hireIn(w.src);
  expect((await w.addStop({ transferTo: { orgId: target } })).status).toBe(201);
  await w.carryAll();
  const orgs = [w.src, w.sub, target, ...(gId ? [gId] : [])];
  const allocations = () =>
    w.inTenant(async (tx) =>
      resultRows(
        await tx.execute(sql`SELECT capacity_id, local_delta, inclusive_delta, reversed
        FROM transfer_establishment_allocations ORDER BY capacity_id, id`),
      ),
    );
  return { w, target, orgs, allocations };
}

it('AC-OA-51 正例：带编转人 + 结束整支编制，组末校验通过；A、S 结束，B = 11，带编分配照常', async () => {
  const { w, target, allocations } = await carriedWorld('oa51-ok', false);
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect((await w.transfers()).map((row) => row.execution_result)).toEqual([1]);
  expect((await w.versions([target])).map((v) => v.inclusive_capacity)).toEqual([10, 11]);
  expect((await w.ended([w.src, w.sub])).map((v) => v.org_id).sort()).toEqual([w.src, w.sub].sort());
  expect(await allocations()).toHaveLength(2);
});

it('AC-OA-51 负例：B 的上级 G 含下级 10 → 组末最终层级约束失败，整组回滚，不是 ESTABLISHMENT_CAPACITY_INSUFFICIENT', async () => {
  const { w, orgs, allocations } = await carriedWorld('oa51-bad', true);
  await w.approve();
  const before = { versions: await w.versions(orgs), allocations: await allocations() };
  expect((await w.run()).completed).toEqual([w.view.id]);
  const text = JSON.stringify([...(await w.outcomes(w.view.id)).values()]) + JSON.stringify(await w.transfers());
  expect(text).toContain(FINAL_LEVEL);
  expect(text).not.toContain('ESTABLISHMENT_CAPACITY_INSUFFICIENT');
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: true });
  expect({ versions: await w.versions(orgs), allocations: await allocations() }).toEqual(before);
});

it('AC-OA-52 切换后：同组两条带编调动互调（中间态越界、终态合法）整组成功', async () => {
  const w = await estWorld(testDb().db, 'oa52-swap');
  const parent = await w.orgOn('编制上级', w.tenant.id, '2020-01-01');
  const target = await w.orgOn('编制目标', parent, '2020-01-01');
  await w.capacity(w.a, 1, { inclusiveCapacity: 2 });
  await w.capacity(parent, 2, { inclusiveCapacity: 12 });
  await w.capacity(target, 0, { inclusiveCapacity: 10 });
  const leaving = await w.hireIn(w.a);
  const arriving = await w.hireIn(target);
  await w.seed(w.view.id, leaving, { departmentId: target, withEstablishment: true });
  await w.seed(w.view.id, arriving, { departmentId: w.a, withEstablishment: true });
  const before = await w.versions([w.a, target, parent]);
  await w.inTenant(async (tx) => {
    const adjustment = await loadAdjustmentHead(tx, w.tenant.id, w.view.id);
    const items = await loadExecutionItems(tx, w.tenant.id, w.view.id, { includeTransfers: true });
    const [lead] = items;
    const ctx = { tenantId: w.tenant.id, timezone: w.tenant.timezone, userId: w.hr.id, now: w.clock() };
    await withEstablishmentGroup(transferExecutor(async () => ALL))(tx, {
      ...ctx,
      commandId: randomUUID(),
      adjustment,
      group: { id: lead!.id, lead: lead!, items },
    });
  });
  const after = await w.versions([w.a, target, parent]);
  const last = (rows: typeof after, orgId: string) => rows.filter((v) => v.org_id === orgId).at(-1)!;
  for (const orgId of [w.a, target, parent])
    expect([last(after, orgId).local_capacity, last(after, orgId).inclusive_capacity]).toEqual([
      last(before, orgId).local_capacity,
      last(before, orgId).inclusive_capacity,
    ]);
  expect(after.length).toBeGreaterThan(before.length);
});
