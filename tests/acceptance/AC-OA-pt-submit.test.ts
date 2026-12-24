/** AC-OA-08 / 27 / 42：兼职明细提交、申请人重提、原键回查和节点披露。 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { addDays, ORG_ADJUSTMENT_SECTION_FIELDS, PART_TIME_BUTTONS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import * as employment from '../../apps/api/src/modules/employment/context.js';
import { bumpPartTimeRevision } from '../../apps/api/src/modules/employment/part-time/store.js';
import * as partTimeAccess from '../../apps/api/src/modules/org-adjustment/part-time-access.js';
import { orgAdjustmentSnapshot } from '../../apps/api/src/modules/org-adjustment/snapshot.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import type { InstanceView } from './AC-APV-support.js';
import { OA_CONDITIONS, oaNodes } from './AC-OA-approval-support.js';
import { ALL, BASE, expectError, only, onlyPeople } from './AC-OA-head-support.js';
import { rename } from './AC-OA-items-support.js';
import { ptCrudWorld, type PtCrudWorld } from './AC-OA-pt-crud-support.js';
import { approvalFixture } from './AC-OA-read-support.js';
import { insertPartTimeRecord } from './AC-PT-support.js';

const testDb = useTestDb();
const missing = '{"error":{"code":"NOT_FOUND","message":"组织调整明细不存在"}}';
const snapshot = (w: PtCrudWorld, id: string) => w.inTenant((tx) => orgAdjustmentSnapshot(tx, w.tenant.id, id));

async function setup(withOrg = false) {
  const w = await ptCrudWorld(testDb().db, 'pt-submit');
  const hrbp = await w.person('合成审批人', w.subject);
  const head = await w.person('合成负责人', w.subject);
  await w.setOrgRoles(w.subject, { hrbp: hrbp.employeeId, head: head.employeeId });
  await w.publishedProcess({ approvalType: 'org_adjustment', conditions: OA_CONDITIONS, nodes: oaNodes() });
  const id = await w.draft([w.a]);
  if (withOrg) await w.item(id, rename(w.a));
  const employeeId = w.employeeId;
  const target = await w.org('合成目标', w.a);
  const source = await w.org('合成来源', w.a);
  await w.added(id, { operation: 1, employeeId, departmentId: target });
  await w.added(id, { operation: 2, employeeId, partTimeRecordId: await w.record(source) });
  await w.added(id, { operation: 3, employeeId, partTimeRecordId: await w.record(w.a), departmentId: w.a });
  const ifMatch = (await w.stored(id))!.revision;
  const submit = (idempotencyKey = randomUUID()) =>
    w.call('POST', `${BASE}/${id}/submit`, { ifMatch, body: {}, idempotencyKey });
  return { w, id, hrbp, submit, target, source };
}

async function revoked(scene: Awaited<ReturnType<typeof setup>>, request: () => Promise<Response>) {
  const { w, id, source, target } = scene;
  const access = w.access;
  const before = await w.stored(id);
  for (const button of ['EditAdjustOrgDetailBtn', PART_TIME_BUTTONS.direct, PART_TIME_BUTTONS.edit]) {
    access.deniedButtons.add(button);
    expect((await request()).status, button).toBe(403);
    access.deniedButtons.clear();
  }
  for (const field of ['partTimeItems.departmentId', 'endDate', 'effectiveDate']) {
    access.deniedFields.add(field);
    expect((await request()).status, field).toBe(403);
    access.deniedFields.clear();
  }
  for (const org of [only(w.subject, w.a, source), only(w.subject, w.a, target), ALL]) {
    access.org = org;
    if (org === ALL) access.employment = EMPTY_SCOPE;
    const res = await request();
    expect([res.status, await res.text()]).toEqual([404, missing]);
  }
  access.employment = ALL;
  expect(await w.stored(id)).toEqual(before);
}

type Scene = Awaited<ReturnType<typeof setup>>;

async function endEarly({ w, id }: Scene) {
  const record = (await w.rows(id)).find((row) => row.operation === 2)!.partTimeRecordId!;
  const end = addDays(w.head().effectiveDate, -2);
  await w.inTenant(async (tx) => {
    await bumpPartTimeRevision(tx, { tenantId: w.tenant.id }, { id: record, employeeId: w.employeeId, revision: 1 });
    await tx.execute(sql`INSERT INTO employment_part_time_terms
      (tenant_id,employee_id,record_id,term_no,end_date,source,command_id)
      VALUES (${w.tenant.id},${w.employeeId},${record},2,${end},'edit',${randomUUID()})`);
  });
}

async function afterRejection({ w, id, hrbp }: Scene) {
  const base = '/api/tenant/approval';
  const list = await w.call('GET', `${base}/instances?role=initiated&businessId=${id}`);
  const [instance] = ((await list.json()) as { items: InstanceView[] }).items;
  const url = `${base}/instances/${instance!.id}`;
  const read = async () => (await (await w.call('GET', url)).json()) as InstanceView;
  const pending = await read();
  const task = pending.tasks.find((t) => t.status === 'pending')!;
  const reject = await w.call(
    'POST',
    `${base}/tasks/${task.id}/reject`,
    {
      ifMatch: pending.revision,
      body: { comment: '合成驳回' },
    },
    hrbp.userId,
  );
  expect(reject.status, await reject.clone().text()).toBe(200);
  const ifMatch = (await read()).revision;
  return () => w.call('POST', `${url}/resubmit`, { ifMatch, body: {} });
}

it.each(['提交', '重提'])('DEC-1487 原兼职已结束，%s报基线冲突，原部门不可见时拒绝披露', async (action) => {
  const scene = await setup();
  const { w, id, submit, target } = scene;
  if (action === '重提') expect((await submit()).status).toBe(200);
  const request = action === '重提' ? await afterRejection(scene) : submit;
  await endEarly(scene);
  const before = await w.stored(id);
  w.access.org = only(w.subject, w.a, target);
  const denied = await request();
  expect([denied.status, await denied.text()]).toEqual([404, missing]);
  w.access.org = ALL;
  await expectError(await request(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_BASELINE_CHANGED');
  expect(await w.stored(id)).toEqual(before);
});

it('DEC-1487 提交后原兼职结束，原键仍按现权复核并返回首次结果', async () => {
  const scene = await setup();
  const { w, id, submit } = scene;
  const key = randomUUID();
  const first = await submit(key);
  expect(first.status).toBe(200);
  await endEarly(scene);
  await revoked(scene, () => submit(key));
  const replay = await submit(key);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(await first.json());
  expect((await w.audits(id)).filter((a) => a === 'org-adjustment.submit')).toHaveLength(1);
});

it.each(['提交', '重提', '整单刷新', '提交重放', '删行重放'])('DEC-1487 %s先判全部兼职行的任职范围', async (action) => {
  const scene = await setup(action === '重提');
  const { w, id, submit, target } = scene;
  const key = randomUUID();
  if (action === '重提' || action.endsWith('重放')) expect((await submit(key)).status).toBe(200);
  if (action === '删行重放') {
    await w.inTenant((tx) => tx.execute(sql`DELETE FROM org_adjustment_part_time_items WHERE adjustment_id=${id}`));
  }
  let request = () => submit(key);
  if (action === '重提') request = await afterRejection(scene);
  if (action === '整单刷新') request = () => w.rebaseAll(id);
  const before = await w.stored(id);
  const state = await w.state(id);
  const denied = async () => {
    const res = await request();
    expect([res.status, await res.text()]).toEqual([404, missing]);
  };
  // 人员与组织对象都可见，首行目标部门不在任职写范围内。
  w.access.employment = onlyPeople(w.a, w.employeeId);
  await denied();
  w.access.deniedFields.add('partTimeItems.departmentId');
  await denied();
  w.access.deniedFields.clear();
  // 首行目标恢复可达，第二行的原兼职部门仍在范围外。
  w.access.employment = onlyPeople(target, w.employeeId);
  w.access.deniedButtons.add(PART_TIME_BUTTONS.direct);
  await denied();
  w.access.deniedButtons.clear();
  if (action === '重提') {
    w.access.deniedFields.add('orgItems.name');
    await denied();
    w.access.employment = ALL;
    expect((await request()).status).toBe(403);
  }
  expect(await w.stored(id)).toEqual(before);
  expect(await w.state(id)).toEqual(state);
});

it.each(['submit', 'rebase'])('DEC-1487 %s 回查预检后收回后行任职范围，404 先于首行按钮拒绝', async (action) => {
  const w = await ptCrudWorld(testDb().db, 'pt-scope-change');
  const id = await w.draft();
  const employeeId = w.employeeId;
  await w.added(id, { operation: 1, employeeId, departmentId: w.a });
  await w.added(id, { operation: 2, employeeId, partTimeRecordId: await w.record(w.b) });
  const before = await w.stored(id);
  const state = await w.state(id);
  const request = () => w.call('POST', `${BASE}/${id}/${action}`, { ifMatch: state.revision, body: {} });
  w.access.deniedButtons.add(PART_TIME_BUTTONS.direct);
  const authorize = partTimeAccess.authorizePartTime;
  let rounds = 0;
  const probe = vi.spyOn(partTimeAccess, 'authorizePartTime').mockImplementation((...args) => {
    // 首次因按钮被拒，命令回查再过整单预检。第二次进入首行时才撤掉乙部门。
    if (args[4].after?.operation === 1 && ++rounds === 2) w.access.employment = onlyPeople(w.a, employeeId);
    return authorize(...args);
  });
  try {
    const response = await request();
    expect(rounds).toBe(2);
    expect(await w.stored(id)).toEqual(before);
    expect(await w.state(id)).toEqual(state);
    expect([response.status, await response.text()]).toEqual([404, missing]);
  } finally {
    probe.mockRestore();
  }
});

it('DEC-1487 无关部门收权不误拒，新增与结束正式授权都使用整单预检范围', async () => {
  const w = await ptCrudWorld(testDb().db, 'pt-scope-shared');
  const id = await w.draft();
  const employeeId = w.employeeId;
  await w.added(id, { operation: 1, employeeId, departmentId: w.a });
  await w.added(id, { operation: 2, employeeId, partTimeRecordId: await w.record(w.a) });
  const initial = w.access.employment;
  const authorize = partTimeAccess.authorizePartTime;
  const probe = vi.spyOn(partTimeAccess, 'authorizePartTime').mockImplementationOnce((...args) => {
    w.access.employment = onlyPeople(w.a, employeeId);
    return authorize(...args);
  });
  const write = vi.spyOn(employment, 'requireEmploymentWrite');
  try {
    const response = await w.rebaseAll(id);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(write.mock.calls.map(([, operation]) => operation)).toEqual(['create', 'update']);
    for (const [emp] of write.mock.calls) expect(emp.scope).toBe(initial);
  } finally {
    write.mockRestore();
    probe.mockRestore();
  }
});

it('AC-OA-42 三类行首次提交和驳回后的审批中心重提都复核按钮、字段、原部门、目标和员工范围', async () => {
  const scene = await setup();
  const { submit } = scene;
  await revoked(scene, submit);
  const res = await submit();
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await res.json()).toMatchObject({ approvalStatus: 1 });
  const resubmit = await afterRejection(scene);
  await revoked(scene, resubmit);
  expect((await resubmit()).status).toBe(200);
});

it('DEC-1204 提交同键重放在删行后仍复核首次内容，缺少兼职依据拒绝，单据只写一次', async () => {
  const scene = await setup();
  const { w, id, submit } = scene;
  const key = randomUUID();
  const replay = () => submit(key);
  const first = await replay();
  expect(first.status, await first.clone().text()).toBe(200);
  const body = await first.json();
  expect(body).not.toHaveProperty('partTime');
  await w.inTenant((tx) => tx.execute(sql`DELETE FROM org_adjustment_part_time_items WHERE adjustment_id=${id}`));
  await revoked(scene, replay);
  expect(await (await replay()).json()).toEqual(body);
  expect((await w.audits(id)).filter((a) => a === 'org-adjustment.submit')).toHaveLength(1);
  // 台账只追加；另造同内容但缺首次依据的回执。
  for (const path of ['{partTime}', '{partTime,entries,0,buttons}', '{partTime,entries,0,row,id}']) {
    const incomplete = randomUUID();
    await w.inTenant((tx) =>
      tx.execute(sql`INSERT INTO command_ledger (tenant_id, command_id, request_hash, response_status, response_body)
        SELECT tenant_id, ${incomplete}, request_hash, response_status, response_body #- ${path}::text[]
        FROM command_ledger WHERE command_id=${key}`),
    );
    expect((await submit(incomplete)).status, path).toBe(404);
  }
});

it('DEC-1472 原值按结束与转移分列，空结束日保留，节点勾选同时裁剪两边', async () => {
  const w = await ptCrudWorld(testDb().db, 'pt-originals');
  const id = await w.draft();
  const employeeId = w.employeeId;
  const endDate = addDays(w.head().effectiveDate, 20);
  const positionId = randomUUID();
  const targetPosition = randomUUID();
  await w.inTenant((tx) =>
    tx.execute(sql`INSERT INTO job_position_objects(id, tenant_id)
      VALUES (${positionId}, ${w.tenant.id}), (${targetPosition}, ${w.tenant.id})`),
  );
  const record = await w.inTenant((tx) =>
    insertPartTimeRecord(tx, { tenantId: w.tenant.id, employeeId, departmentId: w.b, positionId, endDate }),
  );
  await w.added(id, { operation: 1, employeeId, departmentId: w.a, endDate });
  const end = await w.added(id, { operation: 2, employeeId, partTimeRecordId: await w.record(w.a) });
  const move = await w.added(id, {
    operation: 3,
    employeeId,
    partTimeRecordId: record,
    departmentId: w.a,
    positionId: targetPosition,
  });
  const snap = await snapshot(w, id);
  const dates = [
    { itemId: end.id, value: null },
    { itemId: move.id, value: endDate },
  ];
  expect(snap.originals).toEqual({
    'partTimeItems.departmentId': [{ itemId: move.id, value: w.b }],
    'partTimeItems.positionId': [{ itemId: move.id, value: positionId }],
    'partTimeItems.endDate': dates,
  });
  expect(snap.changedFields.filter((code) => code.startsWith('partTimeItems.'))).toEqual(
    ORG_ADJUSTMENT_SECTION_FIELDS.partTimeItems,
  );
  const user = await w.member('合成经办');
  const field = 'partTimeItems.endDate';
  const instance = await approvalFixture(w, id, user, [field]);
  const res = await w.call('GET', `/api/tenant/approval/instances/${instance}`, {}, user);
  const { form } = (await res.json()) as InstanceView;
  expect(form.values).toEqual({ [field]: snap.values[field] });
  expect(form.originals).toEqual({ [field]: dates });
  w.access.hiddenByUser.set(user, new Set([field]));
  const masked = await w.call('GET', `/api/tenant/approval/instances/${instance}`, {}, user);
  expect(masked.status).toBe(200);
  const { form: restricted } = (await masked.json()) as InstanceView;
  expect(Object.hasOwn(restricted.values, field)).toBe(false);
  expect(Object.hasOwn(restricted.originals ?? {}, field)).toBe(false);
  w.access.hiddenByUser.delete(user);
  await w.inTenant((tx) =>
    tx.execute(sql`UPDATE employment_business_objects SET revision=revision+1 WHERE id=${record}`),
  );
  expect((await snapshot(w, id)).originals).toEqual({ [field]: [dates[0]] });
});

it('DEC-1472 没有兼职的单据保持原快照字节及键序', async () => {
  const w = await ptCrudWorld(testDb().db, 'pt-empty');
  const view = await w.created();
  const { id, code, subject, effectiveDate, approvalSubjectOrgId, adjustmentRange, content } = view;
  const processCode = 'OrganizationProcess';
  const head = { subject, effectiveDate, approvalSubjectOrgId, adjustmentRange, content };
  const original = {
    approvalType: 'org_adjustment',
    businessType: 'org_adjustment',
    businessId: id,
    fieldObjectCode: 'TenantBase.OrganizationApproval',
    profileFields: [],
    subjectEmployeeId: null,
    title: `组织调整申请 ${code}`,
    values: { ...head, 'orgItems.count': 0 },
    originals: null,
    changedFields: Object.keys(head),
    conditionValues: { processCode, 'adjustment.approvalSubjectOrgId': w.subject },
    latestDepartmentId: w.subject,
    recordDepartmentId: w.subject,
    version: 'revision:1',
    processCode,
  };
  expect(JSON.stringify(await snapshot(w, id))).toBe(JSON.stringify(original));
});
