/**
 * BE-11d2 第 4 轮返工用例（Sol 6.2 第 3 轮 P2-2 / P2-4 / P2-11）：停用组执行拆成范围段 → 落点段 → 写入段。
 * 全部走真实 HTTP + 执行器；读写租户表一律在对应租户的 withTenant 内（F-212）。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { allowDuplicateNames, deactivationWorld, footprint, type DeactivationWorld } from './AC-OA-33-support.js';
import { only } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const world = (label: string) => deactivationWorld(testDb().db, label);

const ok = async (res: Response, status = 200) => {
  expect(res.status, await res.clone().text()).toBe(status);
  return res;
};
/** 部门 orgId 下按名称计数的启用职位（各职位最新版本）。 */
const namedCount = (w: DeactivationWorld, orgId: string, name: string) =>
  w.inTenant(async (tx) => {
    const [row] = resultRows<{ n: number }>(
      await tx.execute(sql`SELECT count(*)::int AS n FROM (
          SELECT DISTINCT ON (object_id) * FROM job_position_versions WHERE tenant_id = ${w.tenant.id}
          ORDER BY object_id, start_date DESC, version_no DESC) v
        WHERE v.org_id = ${orgId} AND v.name = ${name} AND v.enabled`),
    );
    return row!.n;
  });
const outcomes = async (w: DeactivationWorld) =>
  (await w.positionRows()).map((r) => [r.adjust_type, r.execution_result, r.execution_reason]);

it('P2-2 A 只有无人职位、B 原无同名；终审后撤 A 的范围：B 新增同名 / B 不变都先报范围外，业务数据不变', async () => {
  for (const sameNameInB of [true, false]) {
    const w = await world(`r4-p22-${sameNameInB}`);
    const pSrc = await w.position(w.src, '职位甲');
    await ok(await w.addStop(), 201);
    expect((await w.positionRows()).map((r) => r.adjust_type)).toEqual([4, 3]);
    await w.approve();
    // 范围按组织 ID 逐个列出（不含子树）：只撤停用源部门 A，保留其上级、子部门与转移目标 B
    w.access.org = only(w.a, w.sub, w.b);
    if (sameNameInB) await w.position(w.b, '职位甲');
    const marks = await footprint(w);
    await w.run();
    expect(await outcomes(w), `B 新增同名=${sameNameInB}`).toEqual([
      [4, 2, 'APPLICANT_OUT_OF_SCOPE'],
      [3, 2, 'APPLICANT_OUT_OF_SCOPE'],
    ]);
    expect(await footprint(w)).toEqual(marks);
    expect(await w.orgAt(w.src)).toMatchObject({ enabled: true });
    expect(await w.enabledOf(pSrc.id)).toBe(true);
    expect(await namedCount(w, w.b, '职位甲')).toBe(sameNameInB ? 1 : 0);
  }
});

it('P2-4 允许重名：源部门两个同名不同职务职位、B 无同名 → 两条复制都成功，任职人调到对应的复制职位', async () => {
  const w = await world('r4-p24-twins');
  await allowDuplicateNames(w);
  const idle = await w.position(w.src, '职位甲');
  const held = await w.position(w.src, '职位甲', w.otherPost.id);
  const e1 = await w.hireIn(w.src, held.id);
  await ok(await w.addStop(), 201);
  const copies = (await w.positionRows()).filter((r) => r.adjust_type === 4);
  expect(copies.map((r) => r.source_position_id).sort()).toEqual([idle.id, held.id].sort());
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  const rows = await w.positionRows();
  expect(rows.map((r) => [r.adjust_type, r.execution_result, r.execution_reason])).toEqual([
    [4, 1, null],
    [4, 1, null],
    [3, 1, null],
    [3, 1, null],
  ]);
  expect(await namedCount(w, w.b, '职位甲')).toBe(2);
  const made = rows.find((r) => r.adjust_type === 4 && r.source_position_id === held.id)!.created_position_id;
  expect(await w.recordOf(e1)).toEqual({ department_id: w.b, position_id: made });
  expect([await w.enabledOf(idle.id), await w.enabledOf(held.id)]).toEqual([false, false]);
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: false });
});

it('P2-11 无人职位匹配 B 的唯一同名同职务；终审后 B 的职位改名：整组失败、源职位与组织保留', async () => {
  const w = await world('r4-p211-renamed');
  const pSrc = await w.position(w.src, '职位甲');
  const match = await w.position(w.b, '职位甲');
  await ok(await w.addStop(), 201);
  expect((await w.positionRows()).map((r) => [r.adjust_type, r.target_position_id])).toEqual([[3, pSrc.id]]);
  await w.approve();
  await w.editPosition(match.id, { name: '改名后的职位' });
  const marks = await footprint(w);
  await w.run();
  expect(await outcomes(w)).toEqual([[3, 2, 'BASELINE_CHANGED']]);
  expect(await footprint(w)).toEqual(marks);
  expect(await w.enabledOf(pSrc.id)).toBe(true);
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: true });
  expect(await namedCount(w, w.b, '职位甲')).toBe(0);
});
