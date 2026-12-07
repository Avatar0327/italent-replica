import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { transferWorld } from './AC-OA-11cb-support.js';
import {
  allowDuplicateNames,
  deactivationWorld,
  footprint,
  populatedWorld,
  type DeactivationWorld,
  type Json,
} from './AC-OA-33-support.js';
import { BASE, only, expectError } from './AC-OA-head-support.js';
import { E } from './AC-OA-exec-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const world = (label: string) => deactivationWorld(testDb().db, label);

const populated = (label: string) => populatedWorld(testDb().db, label);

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

it('DEC-1082① 无同名职位：复制新职位，人员落在复制出的职位上（走职位明细创建链）', async () => {
  const w = await world('oa33-copy');
  const pSrc = await w.position(w.src, '职位甲');
  const e1 = await w.hireIn(w.src, pSrc.id);
  await created(w);
  const copies = (await w.positionRows()).filter((r) => r.adjust_type === 4);
  expect(copies).toHaveLength(1);
  expect(copies[0]).toMatchObject({ source_position_id: pSrc.id, org_id: w.b });
  expect(copies[0]!.generated_by_item_id).toBeTruthy();
  const [row] = await w.transfers();
  expect(row).toMatchObject({ employee_id: e1, position_id: null, position_item_id: copies[0]!.id });
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  const made = (await w.positionRows()).find((r) => r.adjust_type === 4)!.created_position_id!;
  expect(made).toBeTruthy();
  expect(await w.recordOf(e1)).toEqual({ department_id: w.b, position_id: made });
  expect(await w.enabledOf(made)).toBe(true);
  expect(await w.enabledOf(pSrc.id)).toBe(false);
  const [info] = await w.inTenant(async (tx) =>
    resultRows<{ name: string; org_id: string; post_id: string }>(
      await tx.execute(sql`SELECT name, org_id, post_id FROM job_position_versions WHERE object_id = ${made}`),
    ),
  );
  expect(info).toMatchObject({ name: '职位甲', org_id: w.b, post_id: w.post.id });
});

it('DEC-1082① 反：同名异职务整单 409，响应体不含候选明细', async () => {
  const w = await world('oa33-otherpost');
  const pSrc = await w.position(w.src, '职位甲');
  const other = await w.position(w.b, '职位甲', w.otherPost.id);
  await w.hireIn(w.src, pSrc.id);
  const mark = await w.mark();
  const res = await w.addStop();
  await expectError(res.clone(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_TRANSFER_POSITION_UNMATCHED');
  await w.expectNoDisclosure(res, [other.id, '职位甲', w.otherPost.id]);
  await w.untouched(mark);
});

async function duplicatesAllowed(label: string) {
  const w = await world(label);
  await allowDuplicateNames(w);
  const pSrc = await w.position(w.src, '职位甲');
  await w.hireIn(w.src, pSrc.id);
  return { w, pSrc };
}

it('DEC-1082① 反：多个同名同职务整单 409，响应体不含候选明细', async () => {
  const { w } = await duplicatesAllowed('oa33-many');
  const first = await w.position(w.b, '职位甲');
  const second = await w.position(w.b, '职位甲');
  const mark = await w.mark();
  const res = await w.addStop();
  await expectError(res.clone(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_TRANSFER_POSITION_UNMATCHED');
  await w.expectNoDisclosure(res, [first.id, second.id, '职位甲']);
  await w.untouched(mark);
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

it('DEC-1082② 反：新部门只有同名异职务职位时改目标 409；未开分批转移不可改生成行', async () => {
  const { w, e1 } = await populated('oa33-batch-neg');
  const c = await w.orgOn('目标丁', w.b, '2020-01-01');
  const other = await w.position(c, '职位甲', w.otherPost.id);
  await created(w);
  const [mine] = (await w.transfers()).filter((r) => r.employee_id === e1);
  const res = await w.patchTransfer(w.view.id, mine!.id, { department: { orgId: c } });
  await w.expectNoDisclosure(res, ['职位甲', other.id]);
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

it('DEC-1082② 正：新部门没有同名职位时改目标，按本人新部门复制职位，执行后落在复制出的职位上', async () => {
  const { w, e1 } = await populated('oa33-batch-copy');
  const c = await w.orgOn('目标戊', w.b, '2020-01-01');
  await created(w);
  const [mine] = (await w.transfers()).filter((r) => r.employee_id === e1);
  const res = await w.patchTransfer(w.view.id, mine!.id, { department: { orgId: c } });
  expect(res.status, await res.clone().text()).toBe(200);
  const row = (await w.transfers()).find((r) => r.employee_id === e1)!;
  expect(row).toMatchObject({ department_id: c, position_id: null });
  expect(row.position_item_id).toBeTruthy();
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  const record = await w.recordOf(e1);
  expect(record.department_id).toBe(c);
  expect(record.position_id).toBeTruthy();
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

it('AC-OA-33 ③ 失败：两名人员已真实转完，整组回滚——任职版本、业务单、审计、outbox、职位、组织都不变', async () => {
  const { w, pSrc, pSub, e1, e2 } = await populated('oa33-rollback');
  await created(w);
  await w.approve();
  // 审批后源职位乙被外部改出新版本：人员转移（②）都能写完，停用源职位（③）才发现依据已变
  await w.editPosition(pSub.id, { responsibilities: '审批后外部改动' });
  const [recordsBefore, footprintBefore] = [await Promise.all([e1, e2].map((id) => w.records(id))), await footprint(w)];
  await w.run();
  expect((await w.transfers()).every((r) => r.execution_result === 2)).toBe(true);
  expect((await w.positionRows()).every((r) => r.execution_result === 2)).toBe(true);
  expect(await Promise.all([e1, e2].map((id) => w.records(id)))).toEqual(recordsBefore);
  expect(await w.recordOf(e1)).toMatchObject({ department_id: w.src });
  expect(await w.recordOf(e2)).toMatchObject({ department_id: w.sub });
  expect(await footprint(w)).toEqual(footprintBefore);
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
  const capacityMark = await withCapacity.mark();
  await expectError(await withCapacity.addStop(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_TRANSFER_NOT_AVAILABLE');
  await withCapacity.untouched(capacityMark);

  const withPartTime = await world('oa33-parttime');
  const person = await withPartTime.hireIn(withPartTime.b);
  const employee = await withPartTime.call('GET', `/api/tenant/employment/employees/${person}`);
  const part = await withPartTime.call('POST', `/api/tenant/employment/employees/${person}/part-times`, {
    ifMatch: ((await employee.json()) as { revision: number }).revision,
    body: { partTimeType: 'part_time', startDate: '2026-09-10', fields: { departmentId: withPartTime.sub } },
  });
  expect(part.status, await part.clone().text()).toBe(201);
  const partMark = await withPartTime.mark();
  await expectError(await withPartTime.addStop(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_TRANSFER_NOT_AVAILABLE');
  await withPartTime.untouched(partMark);
});

it('AC-OA-33 越权反例：目标部门、源员工超出申请人范围 404/403；跨租户目标不可用；均不留行', async () => {
  const { w } = await populated('oa33-scope');
  const mark = await w.mark();
  w.access.org = only(w.a);
  const denied = await w.addStop();
  expect([403, 404], await denied.clone().text()).toContain(denied.status);
  await w.untouched(mark);
  w.access.org = only(w.a, w.b);
  w.scopes.employment = only(w.sub);
  const hidden = await w.addStop();
  expect(hidden.status, await hidden.clone().text()).toBe(404);
  await w.untouched(mark);
  w.scopes.employment = only(w.a, w.b);
  const foreign = await transferWorld(testDb().db, 'oa33-foreign');
  const cross = await w.addStop({ transferTo: { orgId: foreign.b } });
  expect([400, 404], await cross.clone().text()).toContain(cross.status);
  await w.untouched(mark);
});
