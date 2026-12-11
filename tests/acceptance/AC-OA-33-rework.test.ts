/**
 * BE-11d2 第 2 轮返工用例（Sol 6.2 首轮 10×P2 + 1×P3，及派发单对 DEC-1082① 的更正）。
 * 全部走真实 HTTP + 执行器；读写租户表一律在对应租户的 withTenant 内（F-212）。
 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { lockJobTenant } from '../../apps/api/src/modules/job/settings.js';
import {
  allowDuplicateNames,
  deactivationWorld,
  fillPositions,
  populatedWorld,
  type DeactivationWorld,
  type Json,
} from './AC-OA-33-support.js';
import { BASE, bodyOf, expectError, only } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const world = (label: string) => deactivationWorld(testDb().db, label);
const populated = (label: string) => populatedWorld(testDb().db, label);

const created = async (w: DeactivationWorld, over: Json = {}) => {
  const res = await w.addStop(over);
  expect(res.status, await res.clone().text()).toBe(201);
};
const errorOf = async (res: Response) => {
  const body = await bodyOf(res);
  return { status: res.status, code: body.error?.code, reason: body.error?.details?.reason };
};
const positionItem = async (w: DeactivationWorld, body: Json) =>
  w.call('POST', `${BASE}/${w.view.id}/position-items`, { ifMatch: (await w.stored(w.view.id))!.revision, body });
const mineOf = async (w: DeactivationWorld, employeeId: string) =>
  (await w.transfers()).find((row) => row.employee_id === employeeId)!;
const retarget = (w: DeactivationWorld, itemId: string, body: Json) => w.patchTransfer(w.view.id, itemId, body);

it('P2-1 分批改目标先判范围：范围外部门有无同名职位，拒绝完全一致', async () => {
  const { w, e1 } = await populated('r2-p21');
  const root = (await w.orgAt(w.a))!.parent_id!;
  const matched = await w.orgOn('范围外有匹配', root, '2020-01-01');
  await w.position(matched, '职位甲');
  const plain = await w.orgOn('范围外无匹配', root, '2020-01-01');
  await created(w);
  const mine = await mineOf(w, e1);
  w.access.org = only(w.a, w.b);
  const withMatch = await retarget(w, mine.id, { department: { orgId: matched } });
  const without = await retarget(w, mine.id, { department: { orgId: plain } });
  expect(withMatch.status).not.toBe(200);
  expect(await errorOf(without)).toEqual(await errorOf(withMatch));
  expect(await errorOf(without.clone())).not.toMatchObject({ reason: 'ORG_ADJUSTMENT_TRANSFER_POSITION_UNMATCHED' });
  expect((await mineOf(w, e1)).department_id).toBe(w.b);
});

it('P2-2 终审后停用行自己的转移目标失去范围：即使人员已全部改到别处也整组失败', async () => {
  const { w, e1, e2 } = await populated('r2-p22');
  const target = await w.orgOn('停用行目标', w.b, '2020-01-01');
  const c = await w.orgOn('目标丙', w.b, '2020-01-01');
  await w.position(target, '职位甲');
  await w.position(target, '职位乙');
  await w.position(c, '职位甲');
  await w.position(c, '职位乙');
  await created(w, { transferTo: { orgId: target } });
  for (const id of [e1, e2]) {
    const res = await retarget(w, (await mineOf(w, id)).id, { department: { orgId: c } });
    expect(res.status, await res.clone().text()).toBe(200);
  }
  await w.approve();
  // 保留单头范围、源部门及子部门，只撤掉停用行自己的转移目标。
  w.access.org = only(w.a, w.b, w.src, w.sub, c);
  await w.run();
  expect((await w.transfers()).map((r) => [r.execution_result, r.execution_reason])).toEqual([
    [2, 'APPLICANT_OUT_OF_SCOPE'],
    [2, 'APPLICANT_OUT_OF_SCOPE'],
  ]);
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: true });
  expect(await w.recordOf(e1)).toMatchObject({ department_id: w.src });
});

it('P2-2 只有职位行、没有调动行时同样复核停用行自己的转移目标', async () => {
  const w = await world('r2-p22-idle');
  const target = await w.orgOn('停用行目标', w.b, '2020-01-01');
  const pSrc = await w.position(w.src, '职位甲');
  await w.position(target, '职位甲');
  await created(w, { transferTo: { orgId: target } });
  expect(await w.transfers()).toEqual([]);
  await w.approve();
  w.access.org = only(w.a, w.b, w.src, w.sub);
  await w.run();
  expect((await w.positionRows()).map((r) => [r.execution_result, r.execution_reason])).toEqual([
    [2, 'APPLICANT_OUT_OF_SCOPE'],
  ]);
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: true });
  expect(await w.enabledOf(pSrc.id)).toBe(true);
});

it('P2-3 先保存搬走再停用转移：被搬走的职位不能作为匹配引用（直接改所属组织）', async () => {
  const { w, tSrc } = await populated('r2-p23-move-first');
  const c = await w.orgOn('搬入部门', w.b, '2020-01-01');
  const moved = await positionItem(w, { adjustType: 2, targetPositionId: tSrc.id, orgId: c });
  expect(moved.status, await moved.clone().text()).toBe(201);
  await expectError(await w.addStop(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_POSITION_STILL_REFERENCED');
  expect(await w.transfers()).toEqual([]);
  expect((await w.positionRows()).map((r) => r.adjust_type)).toEqual([2]);
});

it('P2-3 搬往本单新增部门（orgItemId）同样受引用检查，先后顺序都拒绝', async () => {
  const first = await populated('r2-p23-virtual-a');
  const org = (await first.w.item(first.w.view.id, newOrg(first.w.b))).items[0]!;
  const moved = await positionItem(first.w, { adjustType: 2, targetPositionId: first.tSrc.id, orgItemId: org.id });
  expect(moved.status, await moved.clone().text()).toBe(201);
  await expectError(await first.w.addStop(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_POSITION_STILL_REFERENCED');

  const second = await populated('r2-p23-virtual-b');
  const other = (await second.w.item(second.w.view.id, newOrg(second.w.b))).items[0]!;
  await created(second.w);
  await expectError(
    await positionItem(second.w, { adjustType: 2, targetPositionId: second.tSrc.id, orgItemId: other.id }),
    409,
    'CONFLICT',
    'ORG_ADJUSTMENT_POSITION_STILL_REFERENCED',
  );
});

it('P2-3 执行期复核：搬职位前，生效日仍有人任职在原部门并指向它 → 搬移失败', async () => {
  const { w } = await populated('r2-p23-exec');
  const c = await w.orgOn('搬入部门', w.b, '2020-01-01');
  const idle = await w.position(w.b, '无人职位');
  const moved = await positionItem(w, { adjustType: 2, targetPositionId: idle.id, orgId: c });
  expect(moved.status, await moved.clone().text()).toBe(201);
  await w.approve();
  const late = await w.hireIn(w.b, idle.id);
  await w.run();
  const row = (await w.positionRows()).find((r) => r.target_position_id === idle.id)!;
  expect(row.execution_result).toBe(2);
  expect(await w.recordOf(late)).toEqual({ department_id: w.b, position_id: idle.id });
});

it('P2-4 终审后目标部门新增同名同职务职位：每行重判不再唯一，整组失败', async () => {
  const { w, e1 } = await populated('r2-p24-added');
  await created(w);
  await w.approve();
  await allowDuplicateNames(w);
  await w.position(w.b, '职位甲');
  await w.run();
  expect((await w.transfers()).every((r) => r.execution_result === 2)).toBe(true);
  expect(await w.recordOf(e1)).toMatchObject({ department_id: w.src });
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: true });
});

it('P2-4 终审后被匹配的职位改名：重判不再匹配，整组失败', async () => {
  const { w, tSrc, e1 } = await populated('r2-p24-renamed');
  await created(w);
  await w.approve();
  await w.editPosition(tSrc.id, { name: '已改名职位' });
  await w.run();
  expect((await w.transfers()).every((r) => r.execution_result === 2)).toBe(true);
  expect(await w.recordOf(e1)).toMatchObject({ department_id: w.src });
});

it('P2-5 目标部门启用职位超过 501 个：候选在库里按名称与职务过滤，唯一匹配仍成立', async () => {
  const { w, tSrc, e1 } = await populated('r2-p25');
  await fillPositions(w, tSrc.id, 510);
  await created(w);
  expect((await mineOf(w, e1)).position_id).toBe(tSrc.id);
});

it('P2-6 分批改目标：可单独改直线 / 虚线经理，也可与部门一起改；职位只在部门变化时重算', async () => {
  const { w, tSrc, e1 } = await populated('r2-p26');
  const c = await w.orgOn('目标丙', w.b, '2020-01-01');
  const cSrc = await w.position(c, '职位甲');
  const manager = await w.hireIn(w.b);
  await created(w);
  const id = (await mineOf(w, e1)).id;
  const direct = await retarget(w, id, { directManagerId: manager });
  expect(direct.status, await direct.clone().text()).toBe(200);
  expect(await mineOf(w, e1)).toMatchObject({ department_id: w.b, position_id: tSrc.id, direct_manager_id: manager });
  const dotted = await retarget(w, id, { dottedManagerId: manager });
  expect(dotted.status, await dotted.clone().text()).toBe(200);
  expect(await mineOf(w, e1)).toMatchObject({ department_id: w.b, position_id: tSrc.id, dotted_manager_id: manager });
  const both = await retarget(w, id, { department: { orgId: c }, directManagerId: null });
  expect(both.status, await both.clone().text()).toBe(200);
  expect(await mineOf(w, e1)).toMatchObject({ department_id: c, position_id: cSrc.id, direct_manager_id: null });
});

it('P2-7 生成行与手写职位行同一职位互斥：手写行在先则整条停用命令回滚', async () => {
  const { w, pSrc } = await populated('r2-p27-exclusive');
  const own = await positionItem(w, { adjustType: 2, targetPositionId: pSrc.id, name: '手写改名' });
  expect(own.status, await own.clone().text()).toBe(201);
  await expectError(await w.addStop(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_DUPLICATE');
  expect(await w.transfers()).toEqual([]);
  expect((await w.positionRows()).map((r) => r.generated_by_item_id)).toEqual([null]);
});

it('P2-7 生成的停用行与复制行一并计入 500 条上限，超限整条命令回滚', async () => {
  const w = await world('r2-p27-cap');
  const pSrc = await w.position(w.src, '职位甲');
  await w.hireIn(w.src, pSrc.id);
  await w.inTenant((tx) =>
    tx.execute(sql`INSERT INTO org_adjustment_position_items
      (id, tenant_id, adjustment_id, seq, adjust_type, org_id, name, post_id)
      SELECT gen_random_uuid(), ${w.tenant.id}, ${w.view.id}, g, 1, ${w.b}, '占位职位' || g, ${w.post.id}
      FROM generate_series(1, 499) g`),
  );
  const res = await w.addStop();
  await expectError(res, 413, 'PAYLOAD_TOO_LARGE', 'ORG_ADJUSTMENT_LIMIT_EXCEEDED');
  expect(await w.transfers()).toEqual([]);
  expect(await w.positionRows()).toHaveLength(499);
});

it('P2-8 保存后新增兼职再提交：仍是 409 ORG_ADJUSTMENT_TRANSFER_NOT_AVAILABLE（编制不再拦，11e §5.7）', async () => {
  const part = await populated('r2-p28-part');
  await created(part.w);
  const employee = await part.w.call('GET', `/api/tenant/employment/employees/${part.e1}`);
  const added = await part.w.call('POST', `/api/tenant/employment/employees/${part.e1}/part-times`, {
    ifMatch: ((await employee.json()) as { revision: number }).revision,
    body: { partTimeType: 'part_time', startDate: '2026-09-10', fields: { departmentId: part.w.sub } },
  });
  expect(added.status, await added.clone().text()).toBe(201);
  await expectError(await part.w.submit(part.w.view.id), 409, 'CONFLICT', 'ORG_ADJUSTMENT_TRANSFER_NOT_AVAILABLE');

  const capacity = await populated('r2-p28-capacity');
  await created(capacity.w);
  const schemeId = randomUUID();
  await capacity.w.inTenant(async (tx) => {
    await tx.execute(sql`INSERT INTO establishment_scheme_objects (id, tenant_id)
      VALUES (${schemeId}, ${capacity.w.tenant.id})`);
    await tx.execute(sql`INSERT INTO establishment_objects (tenant_id, org_id, scheme_id, period_start, period_end)
      VALUES (${capacity.w.tenant.id}, ${capacity.w.sub}, ${schemeId}, '2026-01-01', '2026-12-31')`);
  });
  const submitted = await capacity.w.submit(capacity.w.view.id);
  expect(submitted.status, await submitted.clone().text()).toBeLessThan(300);
});

/** 轮询 pg_stat_activity，直到本库有后端处于锁等待（最多 30 秒）。 */
async function waitForLockWait() {
  for (let i = 0; i < 300; i += 1) {
    const [row] = resultRows<{ n: number }>(
      await testDb().db.execute(sql`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`),
    );
    if (row!.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('执行器没有进入锁等待');
}

it.skipIf(!process.env.TEST_DATABASE_URL)(
  'P2-9 锁序：他人持职务体系锁再等同一员工时，停用组不得反向等待（真 PG 双事务交错）',
  async () => {
    const { w, e1 } = await populated('r2-p29');
    await created(w);
    await w.approve();
    let holding!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => (holding = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    // 模拟 HR 直接改职位：先持职务体系锁 J，再去同步直线经理而锁员工
    const holder = w.inTenant(async (tx) => {
      await lockJobTenant(tx, w.jobContext());
      holding();
      await released;
      await tx.execute(sql`SELECT id FROM employment_employees WHERE id = ${e1}::uuid FOR UPDATE`);
    });
    await ready;
    const running = w.run();
    // 第二同步点：库里看到执行器的后端在等锁（它已走到取 J 处），才放持 J 一方去锁员工，确认两事务真的交错
    await waitForLockWait();
    release();
    const [held, ran] = await Promise.allSettled([holder, running]);
    expect(held.status, String((held as PromiseRejectedResult).reason)).toBe('fulfilled');
    expect(ran.status, String((ran as PromiseRejectedResult).reason)).toBe('fulfilled');
    expect((ran as unknown as PromiseFulfilledResult<{ completed: string[] }>).value.completed).toEqual([w.view.id]);
  },
  180_000,
);
