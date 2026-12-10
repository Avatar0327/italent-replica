/**
 * BE-11d2 第 3 轮返工用例（Sol 6.2 第 2 轮 P2-1/2/3/4/6/7/10/11/12；P2-9 改在 AC-OA-33-rework）。
 * 全部走真实 HTTP + 执行器；读写租户表一律在对应租户的 withTenant 内（F-212）。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import type { AppError } from '../../apps/api/src/errors.js';
import type { GroupExecutor, GroupExecutors } from '../../apps/api/src/modules/org-adjustment/execution-groups.js';
import { transferExecutors } from '../../apps/api/src/modules/org-adjustment/executors/index.js';
import { EMPTY_SCOPE, type ModuleScope } from '../../apps/api/src/modules/permission/scope-types.js';
import { expect, it } from 'vitest';
import {
  allowDuplicateNames,
  deactivationWorld,
  footprint,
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

const ok = async (res: Response, status = 200) => {
  expect(res.status, await res.clone().text()).toBe(status);
  return res;
};
const errorOf = async (res: Response) => {
  const body = await bodyOf(res);
  return { status: res.status, code: body.error?.code, reason: body.error?.details?.reason };
};
const mineOf = async (w: DeactivationWorld, employeeId: string) =>
  (await w.transfers()).find((row) => row.employee_id === employeeId)!;
const retarget = (w: DeactivationWorld, itemId: string, body: Json) => w.patchTransfer(w.view.id, itemId, body);
const positionItem = async (w: DeactivationWorld, body: Json) =>
  w.call('POST', `${BASE}/${w.view.id}/position-items`, { ifMatch: (await w.stored(w.view.id))!.revision, body });
/** 关闭“目标部门放宽”：目标部门须在申请人的任职写入范围内（与人工调动同一开关）。 */
const restrictTargets = async (w: DeactivationWorld) =>
  ok(
    await w.call('PUT', '/api/tenant/employment/transfers/settings', {
      ifMatch: 0,
      body: { unrestrictTargetDepartment: false, autoPopulate: false },
    }),
  );
/** 任职范围只按组织维度：只看记录部门（源员工的现部门、调动目标部门）。 */
const byOrg = (...orgIds: string[]): ModuleScope => ({
  ...EMPTY_SCOPE,
  hasDataPermission: true,
  terms: [{ dimension: 'organization', orgIds, personIds: [] }],
});
/** 目标部门 orgId 下按名称计数的启用职位（生效日现行版本）。 */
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

it('P2-1 分批改目标：目标部门无任职写入范围（未开放宽），唯一匹配与歧义匹配回执一致', async () => {
  const { w, e1 } = await populated('r3-p21-retarget');
  await allowDuplicateNames(w);
  const unique = await w.orgOn('唯一匹配部门', w.b, '2020-01-01');
  await w.position(unique, '职位甲');
  const ambiguous = await w.orgOn('歧义部门', w.b, '2020-01-01');
  await w.position(ambiguous, '职位甲');
  await w.position(ambiguous, '职位甲');
  await ok(await w.addStop(), 201);
  await restrictTargets(w);
  w.access.employment = byOrg(w.src, w.sub, w.b);
  const id = (await mineOf(w, e1)).id;
  const first = await errorOf(await retarget(w, id, { department: { orgId: unique } }));
  const second = await errorOf(await retarget(w, id, { department: { orgId: ambiguous } }));
  expect(first.status).toBe(404);
  expect(second).toEqual(first);
  expect(await mineOf(w, e1)).toMatchObject({ department_id: w.b });
  // 正：给了目标部门的任职范围即可改
  w.access.employment = byOrg(w.src, w.sub, w.b, unique);
  await ok(await retarget(w, id, { department: { orgId: unique } }));
});

it('P2-1 生成：停用行的转移目标无任职写入范围，有无唯一匹配回执一致且不留行', async () => {
  const outcomes = [];
  for (const ambiguous of [false, true]) {
    const w = await world(`r3-p21-generate-${ambiguous}`);
    await allowDuplicateNames(w);
    const pSrc = await w.position(w.src, '职位甲');
    await w.position(w.b, '职位甲');
    if (ambiguous) await w.position(w.b, '职位甲');
    await w.hireIn(w.src, pSrc.id);
    await restrictTargets(w);
    w.access.employment = byOrg(w.src, w.sub);
    const mark = await w.mark();
    outcomes.push(await errorOf(await w.addStop()));
    await w.untouched(mark);
  }
  expect(outcomes[0]!.status).toBe(404);
  expect(outcomes[1]).toEqual(outcomes[0]);
});

it('P2-2 终审后撤掉停用行自身目标、并改名 C 的匹配职位：先报范围外，不报基线变化', async () => {
  const { w, e1, e2 } = await populated('r3-p22');
  const target = await w.orgOn('停用行目标', w.b, '2020-01-01');
  const c = await w.orgOn('目标丙', w.b, '2020-01-01');
  await w.position(target, '职位甲');
  await w.position(target, '职位乙');
  const cSrc = await w.position(c, '职位甲');
  await w.position(c, '职位乙');
  await ok(await w.addStop({ transferTo: { orgId: target } }), 201);
  for (const id of [e1, e2]) await ok(await retarget(w, (await mineOf(w, id)).id, { department: { orgId: c } }));
  await w.approve();
  w.access.org = only(w.a, w.b, w.src, w.sub, c);
  await w.editPosition(cSrc.id, { name: '改名后的职位' });
  await w.run();
  expect((await w.transfers()).map((r) => r.execution_reason)).toEqual([
    'APPLICANT_OUT_OF_SCOPE',
    'APPLICANT_OUT_OF_SCOPE',
  ]);
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: true });
});

it('P2-3 先登记把 C 的职位搬走，再把生成行改到 C 匹配它：PATCH 当场 409', async () => {
  const { w, e1 } = await populated('r3-p23-retarget');
  const c = await w.orgOn('目标丙', w.b, '2020-01-01');
  const cSrc = await w.position(c, '职位甲');
  await ok(await w.addStop(), 201);
  await ok(await positionItem(w, { adjustType: 2, targetPositionId: cSrc.id, orgId: w.b }), 201);
  const id = (await mineOf(w, e1)).id;
  await expectError(
    await retarget(w, id, { department: { orgId: c } }),
    409,
    'CONFLICT',
    'ORG_ADJUSTMENT_POSITION_STILL_REFERENCED',
  );
  expect(await mineOf(w, e1)).toMatchObject({ department_id: w.b });
});

it('P2-3 无人引用的职位真正搬动成功（执行期按职位 + 原部门做存在性查询）', async () => {
  const { w } = await populated('r3-p23-move');
  const c = await w.orgOn('搬入部门', w.b, '2020-01-01');
  const idle = await w.position(w.b, '无人职位');
  await ok(await positionItem(w, { adjustType: 2, targetPositionId: idle.id, orgId: c }), 201);
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect((await w.positionRows()).map((r) => [r.execution_result, r.execution_reason])).toEqual([[1, null]]);
  expect(await namedCount(w, c, '无人职位')).toBe(1);
});

it('P2-4 某人已改去 C，B 后来出现只影响他默认落点的重名：提交仍成功并整组执行', async () => {
  const { w, e1, e2 } = await populated('r3-p24-submit');
  const c = await w.orgOn('目标丙', w.b, '2020-01-01');
  const cSrc = await w.position(c, '职位甲');
  await ok(await w.addStop(), 201);
  await ok(await retarget(w, (await mineOf(w, e1)).id, { department: { orgId: c } }));
  await allowDuplicateNames(w);
  await w.position(w.b, '职位甲');
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect(await w.recordOf(e1)).toEqual({ department_id: c, position_id: cSrc.id });
  expect((await w.recordOf(e2)).department_id).toBe(w.b);
});

it('P2-4 转移到同单新增部门，较早的独立职位行已建好同名同职务职位：执行时按正式部门重判，不再复制', async () => {
  const w = await world('r3-p24-created');
  await allowDuplicateNames(w);
  const pSrc = await w.position(w.src, '职位甲');
  await w.hireIn(w.src, pSrc.id);
  const org = (await w.item(w.view.id, newOrg(w.b))).items[0]!;
  await ok(await w.addStop({ transferTo: { itemId: org.id } }), 201);
  await ok(await positionItem(w, { adjustType: 1, orgItemId: org.id, name: '职位甲', postId: w.post.id }), 201);
  await w.approve();
  await w.run();
  const made = await w.inTenant(async (tx) =>
    resultRows<{ created_org_id: string }>(
      await tx.execute(sql`SELECT created_org_id FROM org_adjustment_org_items WHERE id = ${org.id}`),
    ),
  );
  expect(await namedCount(w, made[0]!.created_org_id, '职位甲')).toBe(1);
  expect((await w.transfers()).map((r) => r.execution_reason)).toEqual(['BASELINE_CHANGED']);
});

it('P2-6 带原部门的经理更新保持职位引用（复制行不被替换、不被清理）', async () => {
  const w = await world('r3-p26');
  const pSrc = await w.position(w.src, '职位甲');
  const e1 = await w.hireIn(w.src, pSrc.id);
  const manager = await w.hireIn(w.b);
  await ok(await w.addStop(), 201);
  const before = await mineOf(w, e1);
  expect(before.position_item_id).toBeTruthy();
  await w.position(w.b, '职位甲');
  await ok(await retarget(w, before.id, { department: { orgId: w.b }, directManagerId: manager }));
  expect(await mineOf(w, e1)).toMatchObject({
    department_id: w.b,
    position_id: null,
    position_item_id: before.position_item_id,
    direct_manager_id: manager,
  });
  expect((await w.positionRows()).filter((r) => r.adjust_type === 4)).toHaveLength(1);
});

/** 产品执行器原样执行，只把抛出的异常记下来再抛出。 */
function capturing(executors: GroupExecutors, errors: unknown[]): GroupExecutors {
  const wrap =
    (run: GroupExecutor): GroupExecutor =>
    async (tx, input) => {
      try {
        return await run(tx, input);
      } catch (error) {
        errors.push(error);
        throw error;
      }
    };
  return Object.fromEntries(Object.entries(executors).map(([key, run]) => [key, wrap(run)]));
}

/** 498 条手写职位行 + 1 条源职位停用 + 1 条只被 e1 引用的复制行 = 500 条。 */
async function fullWorld(label: string, people: number) {
  const w = await world(label);
  const pSrc = await w.position(w.src, '职位甲');
  const ids = [];
  for (let i = 0; i < people; i += 1) ids.push(await w.hireIn(w.src, pSrc.id));
  await w.inTenant((tx) =>
    tx.execute(sql`INSERT INTO org_adjustment_position_items
      (id, tenant_id, adjustment_id, seq, adjust_type, org_id, name, post_id)
      SELECT gen_random_uuid(), ${w.tenant.id}, ${w.view.id}, g, 1, ${w.b}, '占位职位' || g, ${w.post.id}
      FROM generate_series(1, 498) g`),
  );
  await ok(await w.addStop(), 201);
  expect(await w.positionRows()).toHaveLength(500);
  const c = await w.orgOn('无同名部门', w.b, '2020-01-01');
  return { w, ids, c };
}

it('P2-7 等量替换：改去另一个需要复制的部门，旧复制行清理后仍是 500 条，成功', async () => {
  const { w, ids, c } = await fullWorld('r3-p27-swap', 1);
  await ok(await retarget(w, (await mineOf(w, ids[0]!)).id, { department: { orgId: c } }));
  const rows = await w.positionRows();
  expect(rows).toHaveLength(500);
  expect(rows.filter((r) => r.adjust_type === 4).map((r) => r.org_id)).toEqual([c]);
});

it('P2-7 反：旧复制行仍被他人引用，最终 501 条 → 413，整条命令回滚', async () => {
  const { w, ids, c } = await fullWorld('r3-p27-over', 2);
  const before = await mineOf(w, ids[0]!);
  await expectError(
    await retarget(w, before.id, { department: { orgId: c } }),
    413,
    'PAYLOAD_TOO_LARGE',
    'ORG_ADJUSTMENT_LIMIT_EXCEEDED',
  );
  expect(await mineOf(w, ids[0]!)).toEqual(before);
  expect(await w.positionRows()).toHaveLength(500);
});

it('P2-10 第一人经真实调动写入、第二人在③前因汇报循环失败：断言原因且两人完整回滚', async () => {
  const { w, e1, e2 } = await populated('r3-p210');
  await ok(await w.addStop(), 201);
  // 两行互设直线经理：保存时各自的现行经理都不成环；执行时第一人写入后，第二人的校验才看到环
  await ok(await retarget(w, (await mineOf(w, e1)).id, { directManagerId: e2 }));
  await ok(await retarget(w, (await mineOf(w, e2)).id, { directManagerId: e1 }));
  await w.approve();
  const [records, marks] = [await Promise.all([e1, e2].map((id) => w.records(id))), await footprint(w)];
  const errors: unknown[] = [];
  await w.run({ executors: capturing(transferExecutors(w.scopeOf), errors) });
  // 组级共享回执按 §4.5 只公布错误码；行内原因从执行器抛出的异常取。第二人的汇报环只有在第一人已写入新经理后才成立
  expect((await w.transfers()).map((r) => [r.execution_result, r.execution_reason])).toEqual([
    [2, 'VALIDATION_FAILED'],
    [2, 'VALIDATION_FAILED'],
  ]);
  expect(errors.map((e) => (e as AppError).details)).toMatchObject([{ reason: 'REPORTING_CYCLE' }]);
  expect(await Promise.all([e1, e2].map((id) => w.records(id)))).toEqual(records);
  expect(await footprint(w)).toEqual(marks);
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: true });
});

it('P2-11 只有无人任职的启用职位：目标部门无同名 → 复制 + 停用；执行后目标有该职位、源职位停用', async () => {
  const w = await world('r3-p211');
  const pSrc = await w.position(w.src, '职位甲');
  await ok(await w.addStop(), 201);
  expect(await w.transfers()).toEqual([]);
  expect((await w.positionRows()).map((r) => [r.adjust_type, r.source_position_id ?? r.target_position_id])).toEqual([
    [4, pSrc.id],
    [3, pSrc.id],
  ]);
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect(await namedCount(w, w.b, '职位甲')).toBe(1);
  expect(await w.enabledOf(pSrc.id)).toBe(false);
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: false });
});

it('P2-11 反：无人任职的启用职位在目标部门已有唯一同名同职务 → 只停用，不复制；匹配保持时执行成功', async () => {
  const w = await world('r3-p211-match');
  const pSrc = await w.position(w.src, '职位甲');
  const match = await w.position(w.b, '职位甲');
  await ok(await w.addStop(), 201);
  expect((await w.positionRows()).map((r) => [r.adjust_type, r.target_position_id])).toEqual([[3, pSrc.id]]);
  // 第 4 轮：执行期在落点段按正式目标重判，匹配仍成立 → 整组成功，B 只有原匹配职位
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect((await w.positionRows()).map((r) => [r.execution_result, r.execution_reason])).toEqual([[1, null]]);
  expect(await w.enabledOf(pSrc.id)).toBe(false);
  expect(await w.enabledOf(match.id)).toBe(true);
  expect(await namedCount(w, w.b, '职位甲')).toBe(1);
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: false });
});

/** 同键重放：同一请求体、同一 If-Match、同一幂等键。 */
const replayable = (w: DeactivationWorld, itemId: string, body: Json, ifMatch: number) => {
  const key = crypto.randomUUID();
  return () => w.call('PATCH', `${BASE}/${w.view.id}/transfer-items/${itemId}`, { ifMatch, body, idempotencyKey: key });
};

it('P2-12 分批复制的同键重放：撤销职位新增权后被拒', async () => {
  const { w, e1 } = await populated('r3-p212-denied');
  const c = await w.orgOn('无同名部门', w.b, '2020-01-01');
  await ok(await w.addStop(), 201);
  const send = replayable(
    w,
    (await mineOf(w, e1)).id,
    { department: { orgId: c } },
    (await w.stored(w.view.id))!.revision,
  );
  await ok(await send());
  w.access.deniedFields.add('name');
  expect((await send()).status).toBe(403);
});

it('P2-12 清理了旧复制行的改目标，权限不变时即时重放仍成功', async () => {
  const w = await world('r3-p212-pruned');
  const pSrc = await w.position(w.src, '职位甲');
  const e1 = await w.hireIn(w.src, pSrc.id);
  const c = await w.orgOn('有同名部门', w.b, '2020-01-01');
  const cSrc = await w.position(c, '职位甲');
  await ok(await w.addStop(), 201);
  const send = replayable(
    w,
    (await mineOf(w, e1)).id,
    { department: { orgId: c } },
    (await w.stored(w.view.id))!.revision,
  );
  const first = await (await ok(await send())).json();
  expect((await w.positionRows()).filter((r) => r.adjust_type === 4)).toEqual([]);
  expect(await mineOf(w, e1)).toMatchObject({ department_id: c, position_id: cSrc.id });
  const again = await ok(await send());
  expect(await again.json()).toEqual(first);
});
