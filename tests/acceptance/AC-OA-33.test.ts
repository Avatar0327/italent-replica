import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { transferWorld } from './AC-OA-11cb-support.js';
import { deactivationWorld, type DeactivationWorld, type Json } from './AC-OA-33-support.js';
import { BASE, only, expectError } from './AC-OA-head-support.js';
import { E } from './AC-OA-exec-support.js';

const testDb = useTestDb();
const world = (label: string) => deactivationWorld(testDb().db, label);

/** 源部门 + 子部门各一个职位与一名员工；目标部门（B）有同名同职务职位。 */
async function populated(label: string) {
  const w = await world(label);
  const pSrc = await w.position(w.src, '职位甲');
  const pSub = await w.position(w.sub, '职位乙');
  const tSrc = await w.position(w.b, '职位甲');
  const tSub = await w.position(w.b, '职位乙');
  const e1 = await w.hireIn(w.src, pSrc.id);
  const e2 = await w.hireIn(w.sub, pSub.id);
  return { w, pSrc, pSub, tSrc, tSub, e1, e2 };
}

const created = async (w: DeactivationWorld, over: Json = {}) => {
  const res = await w.addStop(over);
  expect(res.status, await res.clone().text()).toBe(201);
  return res;
};

it('AC-OA-33 非空部门（含子部门、人员、职位）停用转移：生成行、同名匹配、整组生效', async () => {
  const { w, pSrc, pSub, tSrc, tSub, e1, e2 } = await populated('oa33-main');
  await created(w);
  const rows = await w.transfers();
  expect(rows.map((r) => [r.employee_id, r.department_id, r.position_id]).sort()).toEqual(
    [
      [e1, w.b, tSrc.id],
      [e2, w.b, tSub.id],
    ].sort(),
  );
  expect(rows.every((r) => r.generated_by_item_id && r.generated_reason)).toBe(true);
  const positions = await w.positionRows();
  expect(positions.map((r) => [r.adjust_type, r.target_position_id]).sort()).toEqual(
    [
      [3, pSrc.id],
      [3, pSub.id],
    ].sort(),
  );
  expect(positions.every((r) => r.generated_by_item_id)).toBe(true);
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect(await w.recordOf(e1)).toEqual({ department_id: w.b, position_id: tSrc.id });
  expect(await w.recordOf(e2)).toEqual({ department_id: w.b, position_id: tSub.id });
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: false });
  expect(await w.orgAt(w.sub)).toMatchObject({ enabled: false });
  expect(await w.enabledOf(pSrc.id)).toBe(false);
  expect(await w.enabledOf(pSub.id)).toBe(false);
  expect(await w.enabledOf(tSrc.id)).toBe(true);
  expect((await w.transfers()).every((r) => r.execution_result === 1)).toBe(true);
});

it('DEC-1082① 反：目标部门没有同名职位不复制，整单 409 且不留行、不披露', async () => {
  const w = await world('oa33-nomatch');
  const pSrc = await w.position(w.src, '职位甲');
  await w.hireIn(w.src, pSrc.id);
  const revision = (await w.stored(w.view.id))!.revision;
  const res = await w.addStop();
  await expectError(res.clone(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_TRANSFER_POSITION_UNMATCHED');
  await w.expectNoDisclosure(res, [pSrc.id, '职位甲']);
  await w.untouched();
  expect((await w.stored(w.view.id))!.revision).toBe(revision);
});

it('DEC-1082① 反：同名异职务整单 409，响应体不含候选明细', async () => {
  const w = await world('oa33-otherpost');
  const pSrc = await w.position(w.src, '职位甲');
  const other = await w.position(w.b, '职位甲', w.otherPost.id);
  await w.hireIn(w.src, pSrc.id);
  const res = await w.addStop();
  await expectError(res.clone(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_TRANSFER_POSITION_UNMATCHED');
  await w.expectNoDisclosure(res, [other.id, '职位甲', w.otherPost.id]);
  await w.untouched();
});

async function duplicatesAllowed(label: string) {
  const w = await world(label);
  const settings = await w.call('PUT', '/api/tenant/job/settings', {
    ifMatch: 0,
    body: { allowDuplicatePositionNames: true, adjustEmployeeDirectManager: false, startDate: '2020-01-01' },
  });
  expect(settings.status, await settings.clone().text()).toBe(200);
  const pSrc = await w.position(w.src, '职位甲');
  await w.hireIn(w.src, pSrc.id);
  return { w, pSrc };
}

it('DEC-1082① 反：多个同名同职务整单 409，响应体不含候选明细', async () => {
  const { w } = await duplicatesAllowed('oa33-many');
  const first = await w.position(w.b, '职位甲');
  const second = await w.position(w.b, '职位甲');
  const res = await w.addStop();
  await expectError(res.clone(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_TRANSFER_POSITION_UNMATCHED');
  await w.expectNoDisclosure(res, [first.id, second.id, '职位甲']);
  await w.untouched();
});

it('DEC-1082① 正：同名异职务与同名同职务并存时，只匹配唯一的同名同职务', async () => {
  const { w } = await duplicatesAllowed('oa33-one-of-two');
  await w.position(w.b, '职位甲', w.otherPost.id);
  const same = await w.position(w.b, '职位甲');
  await created(w);
  expect((await w.transfers()).map((r) => r.position_id)).toEqual([same.id]);
});

it('DEC-1082② 正：分批改目标，职位引用只按本人新部门重算，其余人仍在原目标', async () => {
  const { w, tSrc, tSub, e1, e2 } = await populated('oa33-batch');
  const c = await w.orgOn('目标丙', w.b, '2020-01-01');
  const cSrc = await w.position(c, '职位甲');
  await created(w);
  const [row1, row2] = await w.transfers();
  const own = (employee: string) => [row1!, row2!].find((r) => r.employee_id === employee)!;
  const res = await w.patchTransfer(w.view.id, own(e1).id, { department: { orgId: c } });
  expect(res.status, await res.clone().text()).toBe(200);
  const after = await w.transfers();
  expect(after.find((r) => r.employee_id === e1)).toMatchObject({ department_id: c, position_id: cSrc.id });
  expect(after.find((r) => r.employee_id === e2)).toMatchObject({ department_id: w.b, position_id: tSub.id });
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect(await w.recordOf(e1)).toEqual({ department_id: c, position_id: cSrc.id });
  expect(await w.recordOf(e2)).toEqual({ department_id: w.b, position_id: tSub.id });
  expect(tSrc.id).not.toBe(cSrc.id);
});

it('DEC-1082② 反：新部门没有同名同职务职位时改目标 409；未开分批转移不可改生成行', async () => {
  const { w, e1 } = await populated('oa33-batch-neg');
  const c = await w.orgOn('目标丁', w.b, '2020-01-01');
  await created(w);
  const [mine] = (await w.transfers()).filter((r) => r.employee_id === e1);
  const res = await w.patchTransfer(w.view.id, mine!.id, { department: { orgId: c } });
  await w.expectNoDisclosure(res, ['职位甲']);
  expect((await w.transfers()).find((r) => r.employee_id === e1)!.department_id).toBe(w.b);
  const fixed = await world('oa33-batch-off');
  const p = await fixed.position(fixed.src, '职位甲');
  await fixed.position(fixed.b, '职位甲');
  await fixed.hireIn(fixed.src, p.id);
  await created(fixed, { batchTransfer: false });
  const [row] = await fixed.transfers();
  await expectError(
    await fixed.patchTransfer(fixed.view.id, row!.id, { department: { orgId: fixed.b } }),
    409,
    'CONFLICT',
    'ORG_ADJUSTMENT_ITEM_GENERATED',
  );
});

it('DEC-1082② 单独移动共用职位：仍有人指向原部门拒绝，无人指向时允许', async () => {
  const { w, tSrc } = await populated('oa33-shared');
  const idle = await w.position(w.b, '无人职位');
  await created(w);
  const send = async (target: string) =>
    w.call('POST', `${BASE}/${w.view.id}/position-items`, {
      ifMatch: (await w.stored(w.view.id))!.revision,
      body: { adjustType: 2, targetPositionId: target, orgId: w.a },
    });
  await expectError(await send(tSrc.id), 409, 'CONFLICT', 'ORG_ADJUSTMENT_POSITION_STILL_REFERENCED');
  const ok = await send(idle.id);
  expect(ok.status, await ok.clone().text()).toBe(201);
});

it('AC-OA-33 ③ 前制造失败：整组回滚，源组织、职位、先转的人员都不变', async () => {
  const { w, pSrc, pSub, e1, e2 } = await populated('oa33-rollback');
  await created(w);
  await w.approve();
  // 第二个人的基线在审批后被外部改动：其调动在第一个人转完之后失败
  const [first, second] = [e1, e2].sort();
  await w.inTenant((tx) =>
    tx.execute(sql`UPDATE employment_employees SET revision = revision + 1 WHERE id = ${second}`),
  );
  await w.run();
  expect((await w.transfers()).every((r) => r.execution_result === 2)).toBe(true);
  expect((await w.positionRows()).every((r) => r.execution_result === 2)).toBe(true);
  expect(await w.recordOf(first!)).toMatchObject({ department_id: first === e1 ? w.src : w.sub });
  expect(await w.recordOf(second!)).toMatchObject({ department_id: second === e1 ? w.src : w.sub });
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: true });
  expect(await w.orgAt(w.sub)).toMatchObject({ enabled: true });
  expect(await w.enabledOf(pSrc.id)).toBe(true);
  expect(await w.enabledOf(pSub.id)).toBe(true);
});

it('AC-OA-33 同日入职员工走就地改部门，不新增任职记录', async () => {
  const w = await world('oa33-sameday');
  const hired = await w.staffHiredOnEffectiveDate(w.src);
  await created(w);
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect(await w.recordOf(hired)).toMatchObject({ department_id: w.b });
  const kinds = await w.records(hired);
  expect(kinds.map((r) => r.kind)).toEqual(['hire']);
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: false });
  expect(E).toBe('2026-11-01');
});

it('AC-OA-33 整支含编制或兼职的停用转移仍 409 ORG_ADJUSTMENT_TRANSFER_NOT_AVAILABLE，不留行', async () => {
  const withCapacity = await world('oa33-capacity');
  await withCapacity.hireIn(withCapacity.src);
  const schemeId = randomUUID();
  await withCapacity.inTenant(async (tx) => {
    await tx.execute(sql`INSERT INTO establishment_scheme_objects (id, tenant_id)
      VALUES (${schemeId}, ${withCapacity.tenant.id})`);
    await tx.execute(sql`INSERT INTO establishment_objects (tenant_id, org_id, scheme_id, period_start, period_end)
      VALUES (${withCapacity.tenant.id}, ${withCapacity.sub}, ${schemeId}, '2026-01-01', '2026-12-31')`);
  });
  await expectError(await withCapacity.addStop(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_TRANSFER_NOT_AVAILABLE');
  await withCapacity.untouched();

  const withPartTime = await world('oa33-parttime');
  const person = await withPartTime.hireIn(withPartTime.b);
  const employee = await withPartTime.call('GET', `/api/tenant/employment/employees/${person}`);
  const part = await withPartTime.call('POST', `/api/tenant/employment/employees/${person}/part-times`, {
    ifMatch: ((await employee.json()) as { revision: number }).revision,
    body: { partTimeType: 'part_time', startDate: '2026-09-10', fields: { departmentId: withPartTime.sub } },
  });
  expect(part.status, await part.clone().text()).toBe(201);
  await expectError(await withPartTime.addStop(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_TRANSFER_NOT_AVAILABLE');
  await withPartTime.untouched();
});

it('AC-OA-33 越权反例：目标部门、源员工超出申请人范围 404/403；跨租户目标不可用；均不留行', async () => {
  const { w } = await populated('oa33-scope');
  w.access.org = only(w.a);
  const denied = await w.addStop();
  expect([403, 404], await denied.clone().text()).toContain(denied.status);
  await w.untouched();
  w.access.org = only(w.a, w.b);
  w.scopes.employment = only(w.sub);
  const hidden = await w.addStop();
  expect(hidden.status, await hidden.clone().text()).toBe(404);
  await w.untouched();
  w.scopes.employment = only(w.a, w.b);
  const foreign = await transferWorld(testDb().db, 'oa33-foreign');
  const cross = await w.addStop({ transferTo: { orgId: foreign.b } });
  expect([400, 404], await cross.clone().text()).toContain(cross.status);
  await w.untouched();
});
