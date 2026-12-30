/** AC-OA-08 / 39，审批人编辑兼职明细及同键回查。 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { addDays, PART_TIME_BUTTONS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { vi } from 'vitest';
import * as audit from '../../apps/api/src/audit/record.js';
import { setup as linkage, storedRows } from './AC-OA-02-05-support.js';
import { partTimeNotFound } from '../../apps/api/src/modules/employment/part-time/read.js';
import { editFromApproval } from '../../apps/api/src/modules/org-adjustment/approval-edit.js';
import { applyPartTimeItem } from '../../apps/api/src/modules/org-adjustment/part-time-items.js';
import { orgAdjustmentSnapshot } from '../../apps/api/src/modules/org-adjustment/snapshot.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import type { InstanceView } from './AC-APV-support.js';
import { estWorld } from './AC-OA-11e-support.js';
import { OA_CONDITIONS, oaNodes } from './AC-OA-approval-support.js';
import { ALL, BASE, expectError, only, onlyPeople } from './AC-OA-head-support.js';
import { newOrg, rename, stop } from './AC-OA-items-support.js';
import { ptCrudWorld, type PtCrudWorld } from './AC-OA-pt-crud-support.js';
import { position as formalPosition, seedPositionVersion } from './AC-OA-pt-position-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const dept = 'partTimeItems.departmentId';
const pos = 'partTimeItems.positionId';
const end = 'partTimeItems.endDate';
const columns = [dept, pos, end];
const approval = '/api/tenant/approval';
const cell = (itemId: string, value: unknown) => ({ itemId, value });
const missing = '组织调整明细不存在或不能单独修改';
const notFound = JSON.stringify({
  error: { code: 'VALIDATION_FAILED', message: missing, details: { fields: { partTimeItems: missing } } },
});
const status = async (res: Response, expected = 200) => expect(res.status, await res.clone().text()).toBe(expected);
const ledger = (w: PtCrudWorld, key: string) =>
  w.inTenant(
    async (tx) =>
      resultRows<{ body: Record<string, unknown> }>(
        await tx.execute(sql`SELECT response_body AS body FROM command_ledger WHERE command_id=${key}`),
      )[0]!.body,
  );

async function setup(mode: 'edit' | 'approve' | 'limited' | 'private' = 'edit') {
  const w = await ptCrudWorld(testDb().db, 'pt-approval-edit');
  const actor = await w.person('合成审批人', w.subject);
  const head = await w.person('合成负责人', w.subject);
  await w.setOrgRoles(w.subject, { hrbp: actor.employeeId, head: head.employeeId });
  const editableFields =
    mode === 'limited' || mode === 'private'
      ? [end]
      : [...columns, 'subject', 'effectiveDate', 'adjustmentRange', 'partTimeItems.operation'];
  const nodes = oaNodes([
    {
      editableFields,
      editMode: mode === 'approve' ? 'with_approve' : 'separate',
      ...(mode === 'private' && { formFields: [end] }),
    },
  ]);
  await w.publishedProcess({ approvalType: 'org_adjustment', conditions: OA_CONDITIONS, nodes });
  const id = await w.draft();
  const employeeId = w.employeeId;
  const source = await w.org('合成原部门', w.a);
  const target = await w.org('合成目标', w.a);
  const position = randomUUID();
  await w.inTenant((tx) =>
    tx.execute(sql`INSERT INTO job_position_objects(id,tenant_id) VALUES (${position},${w.tenant.id})`),
  );
  await seedPositionVersion(w, position, w.a);
  const add = await w.added(id, { employeeId, operation: 1, departmentId: w.b });
  const move = await w.added(id, {
    employeeId,
    operation: 3,
    partTimeRecordId: await w.record(source),
    departmentId: w.a,
    positionId: position,
  });
  const stop = await w.added(id, { employeeId, operation: 2, partTimeRecordId: await w.record(w.a) });
  const state = async () => ({ head: await w.stored(id), ...(await w.state(id)) });
  const revision = (await w.state(id)).revision;
  await status(await w.call('POST', `${BASE}/${id}/submit`, { ifMatch: revision, body: {} }));
  const list = await w.call('GET', `${approval}/instances?role=initiated&businessId=${id}`);
  const [instance] = ((await list.json()) as { items: { id: string }[] }).items;
  const detail = () => w.call('GET', `${approval}/instances/${instance!.id}`, {}, actor.userId);
  const pending = (await (await detail()).json()) as InstanceView;
  const task = pending.tasks.find((t) => t.status === 'pending')!;
  const action = mode === 'approve' ? 'approve' : 'edit';
  const send = (fields: Record<string, unknown>, idempotencyKey = randomUUID(), ifMatch = pending.revision) =>
    w.call(
      'POST',
      `${approval}/tasks/${task.id}/${action}`,
      { ifMatch, idempotencyKey, body: { fields } },
      actor.userId,
    );
  return {
    w,
    id,
    employeeId,
    actor,
    add,
    move,
    stop,
    source,
    target,
    position,
    send,
    state,
    detail,
    date: w.head().effectiveDate,
  };
}

it('AC-OA-08 V1 三类行按列合并、审计和快照一致，申请人按钮不参与', async () => {
  const { w, add, move, stop, position, send, date, state } = await setup();
  const before = await state();
  w.access.deniedButtons.add('EditAdjustOrgDetailBtn');
  const day = addDays(date, 3);
  const cutoff = addDays(date, -2);
  const response = await send({
    [dept]: [cell(add.id.toUpperCase(), w.a), cell(move.id, w.b)],
    [pos]: [cell(add.id, position), cell(move.id, null)],
    [end]: [cell(add.id, day), cell(stop.id, cutoff)],
  });
  await status(response);
  const after = await state();
  expect(after.revision).toBe(before.revision + 1);
  expect(after.audits).toBe(before.audits + 3);
  expect(after.rows).toEqual([
    { ...add, departmentId: w.a, positionId: position, endDate: day },
    { ...move, departmentId: w.b, positionId: null },
    { ...stop, endDate: cutoff },
  ]);
  const { form } = (await response.json()) as InstanceView;
  expect(form.values[dept]).toEqual([cell(add.id, w.a), cell(move.id, w.b)]);
  expect(form.values[pos]).toEqual([cell(add.id, position)]);
  expect(form.values[end]).toEqual([cell(add.id, day), cell(move.id, move.endDate), cell(stop.id, cutoff)]);
  expect((await w.itemAudits(add.adjustmentId)).filter((a) => a === 'org-adjustment.item.update')).toHaveLength(3);
});

it('AC-OA-39 V3 禁改列与整批纯载荷错误先于行查找', async () => {
  const { w, id, actor, send, state, add } = await setup();
  const before = await state();
  const ctx = {
    tenantId: w.tenant.id,
    userId: actor.userId,
    timezone: w.tenant.timezone,
    now: w.clock(),
    commandId: randomUUID(),
    expectedRevision: before.revision,
    exitEditAuthorize: w.authorize,
  };
  // 未登记的列不会通过节点白名单，直接核对适配器。
  for (const name of ['operation', 'employeeId', 'partTimeRecordId', 'count', 'unknown']) {
    const key = 'partTimeItems.' + name;
    await expect(
      w.inTenant((tx) => editFromApproval(tx, ctx, id, { [key]: [cell(randomUUID(), 1)] })),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: '该明细字段不能在审批中修改' });
  }
  for (const [key, values] of [
    [end, []],
    [end, [{ itemId: add.id }]],
    [end, [cell(add.id, '坏日期')]],
    [dept, [cell(add.id, null)]],
    [pos, [cell(add.id, { itemRef: null })]],
  ] as const) {
    const stranger = key === pos ? end : pos;
    const res = await send({ [stranger]: [cell(randomUUID(), null)], [key]: values });
    await status(res, 400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(
      /明细字段须按行给值|兼职明细字段格式不正确/,
    );
  }
  expect(await state()).toEqual(before);
});

async function unreachable(res: Response) {
  expect([res.status, await res.text()]).toEqual([400, notFound]);
}

it('AC-OA-39 V4 不存在、跨单、隐藏、员工、原部门和新旧任职目标越界同形', async () => {
  const { w, id, employeeId, move, add, send, state } = await setup();
  const foreign = await w.added(await w.draft(), { operation: 1, employeeId, departmentId: w.a });
  const before = await state();
  const request = (row: string, to = w.a) => send({ [dept]: [cell(row, to)] });
  await unreachable(await request(randomUUID()));
  await unreachable(await request(foreign.id));
  w.access.org = only(w.a, w.b, w.subject);
  await unreachable(await request(move.id));
  w.access.org = ALL;
  w.access.employment = EMPTY_SCOPE;
  await unreachable(await request(add.id));
  w.access.employment = onlyPeople(w.a, employeeId);
  await unreachable(await request(move.id));
  await unreachable(await request(add.id));
  w.access.employment = onlyPeople(w.b, employeeId);
  await unreachable(await request(add.id));
  expect(await state()).toEqual(before);
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    const path = `${BASE}/${id}/part-time-items`;
    await status(
      await w.call(method, method === 'POST' ? path : path + '/' + add.id, { ifMatch: before.revision, body: {} }),
      404,
    );
  }
});

it('AC-OA-39 V5 后行任职范围先于首行兼职按钮', async () => {
  const { w, employeeId, add, move, send, state } = await setup();
  const before = await state();
  const batch = () => send({ [pos]: [cell(add.id, null), cell(move.id, null)] });
  w.access.deniedButtons.add(PART_TIME_BUTTONS.direct);
  w.access.employment = onlyPeople(w.b, employeeId);
  await unreachable(await batch());
  w.access.deniedButtons.add('EditApprovalIngApply');
  await unreachable(await batch());
  w.access.deniedButtons.delete('EditApprovalIngApply');
  w.access.employment = ALL;
  await status(await batch(), 403);
  expect(await state()).toEqual(before);
});

it('AC-OA-39 V6 节点与审批人现权取交集', async () => {
  const { w, actor, add, date, send, state } = await setup('limited');
  const before = await state();
  await status(await send({ [dept]: [cell(add.id, w.a)] }), 403);
  const edit = () => send({ [end]: [cell(add.id, addDays(date, 2))] });
  for (const button of ['EditApprovalIngApply', PART_TIME_BUTTONS.direct]) {
    w.access.deniedButtons.add(button);
    await status(await edit(), 403);
    w.access.deniedButtons.clear();
  }
  w.access.deniedFieldsByUser.set(actor.userId, new Set([end]));
  await status(await edit(), 403);
  expect(await state()).toEqual(before);
});

it('AC-OA-08 V7 新生效日决定转移和结束的边界，缩范围整次回滚', async () => {
  const { w, add, move, stop, date, send, state } = await setup();
  const before = await state();
  const effectiveDate = addDays(date, -3);
  const cutoff = addDays(effectiveDate, -1);
  const edit = (value: string) => send({ effectiveDate, [end]: [cell(move.id, cutoff), cell(stop.id, value)] });
  const bad = await edit(addDays(date, -1));
  await status(bad, 400);
  expect(await bad.text()).toContain('结束日期须在');
  const outside = await send({ adjustmentRange: [w.a], [dept]: [cell(add.id, w.a), cell(move.id, w.b)] });
  await expectError(outside, 400, 'VALIDATION_FAILED', 'ORG_ADJUSTMENT_OUT_OF_RANGE');
  expect(await state()).toEqual(before);
  await status(await edit(cutoff));
  expect((await state()).rows.slice(1).map((r) => r.endDate)).toEqual([cutoff, cutoff]);
});

type Reference = 'unrelated' | 'org' | 'position' | 'positionViaOrg' | 'stop';
async function mixed(extraFields: string[] = [], reference?: Reference | 'attachBoth') {
  const attachBoth = reference === 'attachBoth';
  const editableFields = [
    ...extraFields,
    ...columns,
    'orgItems.name',
    'positionItems.name',
    'establishmentItems.delta',
    'transferItems.departmentId',
  ];
  const w = await estWorld(testDb().db, 'pt-five', {}, { nodes: oaNodes([{ editableFields }]) });
  const { id, effectiveDate } = w.view;
  const org = (await w.item(id, newOrg(attachBoth ? w.src : w.a))).items[0]!.id;
  const existing = (await w.item(id, rename(w.b))).items[0]!.id;
  const otherInput = () =>
    reference === 'stop' ? stop(w.sub, { transferTo: { itemId: org }, batchTransfer: true }) : newOrg(w.sub);
  const other = reference && !attachBoth ? (await w.item(id, otherInput())).items[0]!.id : undefined;
  const owner = attachBoth || reference === 'positionViaOrg' ? { orgItemId: org } : { orgId: w.src };
  const res = await w.call('POST', `${BASE}/${id}/position-items`, {
    ifMatch: await w.revisionOf(id),
    body: { adjustType: 1, name: '合成职位', postId: w.post.id, ...owner },
  });
  await status(res, 201);
  const position = ((await res.json()) as { items: { id: string }[] }).items[0]!.id;
  await w.capacity(w.a, 5);
  const est = await w.estAdd({ operation: 2, orgId: w.a, delta: 1 });
  const transfer = await w.seed(id, await w.staff(w.a));
  const employeeId = await w.staff(w.a);
  const ctx = {
    tenantId: w.tenant.id,
    userId: w.hr.id,
    timezone: 'Asia/Shanghai',
    now: w.clock(),
    expectedRevision: await w.revisionOf(id),
    commandId: randomUUID(),
  };
  const departmentId = reference === 'position' ? w.src : w.a;
  const applied = await w.inTenant((tx) =>
    applyPartTimeItem(tx, { authorize: w.authorize, clock: w.clock }, ctx, {
      id,
      operation: 'add',
      itemId: null,
      input: {
        operation: 1,
        employeeId,
        ...(reference === 'org' || reference === 'positionViaOrg' ? { departmentItemId: org } : { departmentId }),
        ...((reference === 'position' || reference === 'positionViaOrg') && { positionItemId: position }),
      },
    }),
  );
  const pt = (applied.body as { change: { after: { id: string } } }).change.after.id;
  await w.submitted(id);
  const snapshot = () => w.inTenant((tx) => orgAdjustmentSnapshot(tx, w.tenant.id, id));
  const edit = (fields: Record<string, unknown>) => w.act(id, w.hrbp, 'edit', { fields });
  return { w, org, existing, position, est, transfer, pt, edit, effectiveDate, snapshot, other, employeeId };
}

it('AC-OA-08 V2 引用本单新增组织与职位，拒绝失效、隐藏和非新增引用', async () => {
  const { w, org, existing, position, pt, edit, snapshot } = await mixed([], 'attachBoth');
  const ref = (id: string) => [cell(pt, { itemRef: id })];
  await unreachable(await edit({ [dept]: ref(randomUUID()) }));
  await expectError(await edit({ [dept]: ref(existing) }), 400, 'VALIDATION_FAILED');
  w.access.org = only(w.a, w.b, w.view.approvalSubjectOrgId);
  await unreachable(await edit({ [pos]: ref(position) }));
  w.access.org = ALL;
  await status(await edit({ [dept]: ref(org), [pos]: ref(position) }));
  expect((await snapshot()).values).toMatchObject({ [dept]: ref(org), [pos]: ref(position) });
});

it('AC-OA-08 V8 五分区一起提交，兼职校验失败全部回滚', async () => {
  const { w, org, position, est, transfer, pt, edit, effectiveDate, snapshot } = await mixed();
  const before = await snapshot();
  const batch = (day: string) => ({
    'orgItems.name': [cell(org, '合成组织改名')],
    'positionItems.name': [cell(position, '合成职位改名')],
    'establishmentItems.delta': [cell(est, 2)],
    'transferItems.departmentId': [cell(transfer, w.a)],
    [end]: [cell(pt, day)],
  });
  const rejected = await edit(batch(addDays(effectiveDate, -1)));
  await status(rejected, 400);
  expect(await rejected.text()).toContain('结束日期');
  expect(await snapshot()).toEqual(before);
  const fields = batch(addDays(effectiveDate, 2));
  await status(await edit(fields));
  const [, unchanged] = before.values['orgItems.name'] as unknown[];
  expect((await snapshot()).values).toMatchObject({
    ...fields,
    'orgItems.name': [...fields['orgItems.name'], unchanged],
  });
});

async function replayMissing(response: Response) {
  const { code, message, details } = partTimeNotFound();
  await status(response, 404);
  expect(await response.json()).toEqual({ error: { code, message, details } });
}

it('AC-OA-39 V9 重放按首次两侧与原部门复判，权限与依据缺一不可，响应不带内部记录', async () => {
  const { w, id, move, add, date, position, source, employeeId, actor, send, state, target } = await setup('private');
  const key = randomUUID();
  const fields = { [end]: [cell(move.id, null), cell(add.id, addDays(date, 4))] };
  const replay = () => send(fields, key);
  const first = await replay();
  await status(first);
  const original = await first.text();
  const after = await state();
  const second = await replay();
  await status(second);
  expect(await second.text()).toBe(original);
  for (const secret of [position, source, w.a, w.b, 'editRecords', 'basis', 'sourceOrg'])
    expect(original).not.toContain(secret);
  expect(await state()).toEqual(after);
  for (const button of ['EditApprovalIngApply', PART_TIME_BUTTONS.direct, PART_TIME_BUTTONS.edit]) {
    w.access.deniedButtons.add(button);
    await status(await replay(), 403);
    w.access.deniedButtons.clear();
  }
  for (const field of [end, 'endDate']) {
    w.access.deniedFieldsByUser.set(actor.userId, new Set([field]));
    await status(await replay(), 403);
    w.access.deniedFieldsByUser.clear();
  }
  w.access.org = only(w.a, w.b, w.subject);
  await replayMissing(await replay());
  w.access.org = ALL;
  w.access.employment = onlyPeople(w.a, employeeId);
  await replayMissing(await replay());
  w.access.employment = EMPTY_SCOPE;
  await replayMissing(await replay());
  w.access.employment = ALL;
  expect(await ledger(w, key)).toMatchObject({
    editRecords: [
      { section: 'partTime', sourceOrg: source },
      { section: 'partTime', sourceOrg: null },
    ],
  });
  for (const path of [
    'editRecords',
    'editRecords,0,basis',
    'editRecords,0,basis,writes,0',
    'editRecords,0,buttons,0',
    'editRecords,0,buttons',
    'editRecords,0,sourceOrg',
    'editRecords,0,before',
    'editRecords,0,after',
    'editRecords,1,sourceOrg',
  ]) {
    const bad = randomUUID();
    await w.inTenant((tx) =>
      tx.execute(sql`INSERT INTO command_ledger (tenant_id,command_id,request_hash,response_status,response_body)
 SELECT tenant_id,${bad},request_hash,response_status,response_body #- ${'{' + path + '}'}::text[]
 FROM command_ledger WHERE command_id=${key}`),
    );
    await replayMissing(await send(fields, bad));
  }
  await w.inTenant((tx) =>
    tx.execute(sql`INSERT INTO employment_part_time_terms
 (tenant_id,employee_id,record_id,term_no,end_date,source,command_id)
 VALUES (${w.tenant.id},${employeeId},${move.partTimeRecordId},2,${addDays(date, -2)},'edit',${randomUUID()})`),
  );
  await status(await replay());
  await w.inTenant((tx) =>
    tx.execute(sql`UPDATE org_adjustment_part_time_items SET department_id=${target} WHERE id=${move.id}`),
  );
  w.access.org = only(w.a, w.b, w.subject, source);
  await status(await replay());
  await w.inTenant((tx) => tx.execute(sql`DELETE FROM org_adjustment_part_time_items WHERE adjustment_id=${id}`));
  w.access.org = only(w.b, w.subject, source);
  await replayMissing(await replay());
  w.access.org = ALL;
  await status(await replay());
  expect(await state()).toEqual({ ...after, rows: [] });
});

it('AC-OA-39 V9 改绑后旧部门、新部门都要复判', async () => {
  const { w, add, target, send } = await setup();
  const key = randomUUID();
  const replay = () => send({ [dept]: [cell(add.id, target)] }, key);
  await status(await replay());
  for (const allowed of [target, w.b]) {
    w.access.org = only(w.a, w.subject, allowed);
    await replayMissing(await replay());
  }
});

it('AC-OA-39 V10 编辑并同意按改后行校验，重放仍复判', async () => {
  const { w, add, send, state } = await setup('approve');
  const key = randomUUID();
  const edit = () => send({ adjustmentRange: [w.a], [dept]: [cell(add.id, w.a)] }, key);
  const first = await edit();
  await status(first);
  expect(((await first.json()) as InstanceView).revision).toBeGreaterThan(1);
  const after = await state();
  expect(after.rows[0]?.departmentId).toBe(w.a);
  await status(await edit());
  w.access.deniedButtons.add(PART_TIME_BUTTONS.direct);
  await status(await edit(), 403);
  expect(await state()).toEqual(after);
});

it('AC-OA-39 V11 仅改主题，详情与台账仍逐字一致', async () => {
  const { w, send, detail } = await setup();
  const key = randomUUID();
  const first = await send({ subject: '合成修改主题' }, key);
  await status(first);
  const bytes = await first.text();
  expect(bytes).toBe(await (await detail()).text());
  const { id } = JSON.parse(bytes) as InstanceView;
  expect(JSON.stringify(await ledger(w, key))).toBe(JSON.stringify({ instanceId: id }));
});

it('AC-OA-08 V7 原兼职变更不刷新基线，仍由整单校验拒绝', async () => {
  const { w, move, send, state } = await setup();
  await w.inTenant((tx) =>
    tx.execute(sql`UPDATE employment_business_objects SET revision=revision+1 WHERE id=${move.partTimeRecordId}`),
  );
  const before = await state();
  await expectError(await send({ [pos]: [cell(move.id, null)] }), 409, 'CONFLICT', 'ORG_ADJUSTMENT_BASELINE_CHANGED');
  expect(await state()).toEqual(before);
});

it('AC-OA-39 V9 原兼职换到可见部门后仍复核首次原部门的组织与任职范围', async () => {
  const { w, move, employeeId, send } = await setup();
  const key = randomUUID();
  const replay = () => send({ [pos]: [cell(move.id, null)] }, key);
  await status(await replay());
  await w.inTenant(async (tx) => {
    await tx.execute(sql`INSERT INTO employment_payload_versions
 (tenant_id,employee_id,business_id,version_no,previous_version_id,command_id,trigger_business_id,
 kind,mode,effective_date,form_id,selected_staff_id,is_record_snapshot,department_id)
 SELECT tenant_id,employee_id,business_id,version_no+1,id,${randomUUID()},business_id,
 kind,mode,effective_date,form_id,selected_staff_id,true,${w.a}
 FROM employment_payload_versions WHERE business_id=${move.partTimeRecordId} AND version_no=1`);
    await tx.execute(sql`UPDATE employment_business_objects SET revision=revision+1 WHERE id=${move.partTimeRecordId}`);
  });
  await status(await replay());
  w.access.org = only(w.a, w.b, w.subject);
  await replayMissing(await replay());
  w.access.org = ALL;
  w.access.employment = onlyPeople(w.a, employeeId);
  await replayMissing(await replay());
});

it('AC-OA-39 V4 直接给不存在的部门或职位 ID 也在写入前统一拒绝', async () => {
  const { add, send, state } = await setup();
  const before = await state();
  const results = [];
  for (const code of [pos, dept]) {
    const res = await send({ [code]: [cell(add.id, randomUUID())] });
    results.push([res.status, await res.text()]);
  }
  expect(results).toEqual([
    [400, notFound],
    [400, notFound],
  ]);
  expect(await state()).toEqual(before);
});

const parentColumn = 'orgItems.parentOrgId';
const editButton = 'EditApprovalIngApply';
async function referenced(link = false) {
  const editableFields = [
    end,
    dept,
    parentColumn,
    'approvalSubjectOrgId',
    'orgItems.code',
    'orgItems.adjustNewHeadManager',
  ];
  const { w, view, top, unit, headChange } = await linkage(testDb().db, 'pt-r1', {
    nodes: oaNodes([{ editableFields }]),
  });
  const { id, effectiveDate } = view;
  const r = (await w.item(id, newOrg(top))).items[0]!.id;
  const linked = link ? (await w.item(id, headChange())).items[0]!.id : undefined;
  const employeeId = await w.staff(w.a);
  const ctx = {
    tenantId: w.tenant.id,
    userId: w.hr.id,
    timezone: w.tenant.timezone,
    now: w.clock(),
    expectedRevision: await w.revisionOf(id),
    commandId: randomUUID(),
  };
  const result = await w.inTenant((tx) =>
    applyPartTimeItem(tx, { authorize: w.authorize, clock: w.clock }, ctx, {
      id,
      operation: 'add',
      itemId: null,
      input: { operation: 1, employeeId, departmentId: w.a },
    }),
  );
  const pt = (result.body as { change: { after: { id: string } } }).change.after.id;
  await w.submitted(id);
  const { tasks, revision } = await w.instance(id);
  const task = tasks.find((row) => row.status === 'pending')!;
  const send = (fields: Record<string, unknown>, idempotencyKey = randomUUID()) =>
    w.call(
      'POST',
      `${approval}/tasks/${task.id}/edit`,
      { ifMatch: revision, idempotencyKey, body: { fields } },
      w.hrbp.userId,
    );
  const attach = { [dept]: [cell(pt, { itemRef: r })] };
  const reparent = (value: string) => ({ [parentColumn]: [cell(r, value)] });
  const access = (org: string) => {
    w.access.org = only(w.a, w.b, w.subject, org);
  };
  const change = { [end]: [cell(pt, addDays(effectiveDate, 4))] };
  return { w, id, r, top, unit, linked, send, attach, reparent, access, change };
}

it('DEC-1510 P2-1 无审批按钮时组织编码是否占用同形，负责人联动与审计不先写', async () => {
  const { w, id, r, linked, send, change } = await referenced(true);
  const code = await w.inTenant(
    async (tx) =>
      resultRows<{ code: string }>(
        await tx.execute(sql`SELECT code FROM org_versions WHERE org_id=${w.b} ORDER BY version_no DESC LIMIT 1`),
      )[0]!.code,
  );
  const state = async () => ({
    head: await w.state(id),
    generated: await storedRows(w, id),
    events: await w.itemAudits(id),
    snapshot: await w.inTenant((tx) => orgAdjustmentSnapshot(tx, w.tenant.id, id)),
  });
  const before = await state();
  expect(before.generated.length).toBeGreaterThan(0);
  w.access.deniedButtons.add(editButton);
  const calls = vi.spyOn(audit, 'recordAudit');
  try {
    const responses = [];
    for (const value of [code, 'PT-' + randomUUID()]) {
      const res = await send({
        ...change,
        'orgItems.code': [cell(r, value)],
        'orgItems.adjustNewHeadManager': [cell(linked!, false)],
      });
      responses.push([res.status, await res.text()]);
    }
    expect(await state()).toEqual(before);
    expect.soft(calls.mock.calls.filter(([, event]) => event.action.startsWith('org-adjustment.'))).toHaveLength(0);
    expect(responses).toEqual([
      [403, responses[1]![1]],
      [403, responses[1]![1]],
    ]);
  } finally {
    calls.mockRestore();
  }
});

it('DEC-1510 P2-2 职位或编制有权行与不可达兼职混批时 400 优先于审批按钮', async () => {
  const { w, position, est, pt, edit, snapshot, effectiveDate } = await mixed();
  const before = await snapshot();
  w.access.deniedButtons.add(editButton);
  w.access.employment = EMPTY_SCOPE;
  const replies = [];
  for (const other of [
    { 'positionItems.name': [cell(position, '合成职位改名')] },
    { 'establishmentItems.delta': [cell(est, 2)] },
  ]) {
    const res = await edit({ ...other, [end]: [cell(pt, addDays(effectiveDate, 2))] });
    replies.push([res.status, await res.text()]);
  }
  expect(await snapshot()).toEqual(before);
  expect(replies).toEqual([
    [400, notFound],
    [400, notFound],
  ]);
});

it('DEC-1510 P2-2 兼职新侧引用新增组织，改挂前和改挂后都须可达', async () => {
  const { w, id, send, attach, reparent, access, top, unit } = await referenced();
  const snapshot = () => w.inTenant((tx) => orgAdjustmentSnapshot(tx, w.tenant.id, id));
  const state = async () => ({
    head: await w.stored(id),
    details: await snapshot(),
    audits: await w.itemAudits(id),
  });
  const before = await state();
  access(top);
  await unreachable(await send({ ...attach, ...reparent(unit) }));
  access(unit);
  const absent = randomUUID();
  await unreachable(
    await send({
      [dept]: [cell(attach[dept][0]!.itemId, { itemRef: absent })],
      [parentColumn]: [cell(absent, unit)],
    }),
  );
  await unreachable(await send({ ...attach, ...reparent(unit) }));
  expect(await state()).toEqual(before);
  w.access.org = only(w.a, w.b, w.subject, top, unit);
  await status(await send({ ...attach, ...reparent(unit) }));
  expect((await snapshot()).values).toMatchObject({ ...attach, ...reparent(unit) });
});

it('DEC-1510 P2-2 兼职新侧引用隐藏职位并同批改挂进范围，与不存在的职位逐字同形', async () => {
  const org = 'positionItems.orgId';
  const { w, position, pt, edit, snapshot } = await mixed([org]);
  const state = async () => ({ details: await snapshot(), audits: await w.itemAudits(w.view.id) });
  const before = await state();
  w.access.org = only(w.a, w.b, w.view.approvalSubjectOrgId);
  const attach = (id: string) => edit({ [pos]: [cell(pt, { itemRef: id })], [org]: [cell(id, w.a)] });
  await unreachable(await attach(randomUUID()));
  await unreachable(await attach(position));
  expect(await state()).toEqual(before);
});

it('DEC-1510 P2-5 原兼职过期，同批缩范围和改目标，授权失败优先、授权后报基线', async () => {
  const { w, move, add, state, send, position } = await setup();
  const other = await formalPosition(w, w.b);
  const previous = await send({ [dept]: [cell(move.id, w.b)], [pos]: [cell(move.id, other.id)] });
  await status(previous);
  const { revision } = (await previous.json()) as InstanceView;
  await w.inTenant((tx) =>
    tx.execute(sql`UPDATE employment_business_objects SET revision=revision+1 WHERE id=${move.partTimeRecordId}`),
  );
  const before = await state();
  const edit = () =>
    send(
      { adjustmentRange: [w.a], [dept]: [cell(move.id, w.a), cell(add.id, w.a)], [pos]: [cell(move.id, position)] },
      randomUUID(),
      revision,
    );
  w.access.deniedButtons.add(PART_TIME_BUTTONS.direct);
  await status(await edit(), 403);
  w.access.deniedButtons.clear();
  await expectError(await edit(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_BASELINE_CHANGED');
  expect(await state()).toEqual(before);
});

it('DEC-1510 P2-6 引用的新增组织合法改挂后，按首次上级复判两个方向的撤权', async () => {
  const { w, id, send, attach, change, reparent, access, top, unit } = await referenced();
  await status(await send(attach));
  const { tasks, revision } = await w.instance(id);
  const task = tasks.find((t) => t.status === 'pending')!;
  const idempotencyKey = randomUUID();
  const replay = () =>
    w.call(
      'POST',
      `${approval}/tasks/${task.id}/edit`,
      { ifMatch: revision, idempotencyKey, body: { fields: change } },
      w.hrbp.userId,
    );
  await status(await replay());
  await status(await w.act(id, w.hrbp, 'edit', { fields: reparent(unit) }));
  access(unit);
  const lost = await replay();
  access(top);
  const retained = await replay();
  expect([lost.status, retained.status]).toEqual([404, 200]);
  await replayMissing(lost);
});

it('DEC-1510 P2-6 同批改主体后只撤旧主体范围，重放仍拒绝', async () => {
  const { w, send, change } = await referenced();
  const key = randomUUID();
  const replay = () => send({ ...change, approvalSubjectOrgId: w.b }, key);
  await status(await replay());
  w.access.main = only(w.b);
  await replayMissing(await replay());
});

it.each(['effectiveDate', 'approvalSubjectOrgId'])('DEC-1510 P3 第二条回执 %s 不一致，拒绝整批', async (field) => {
  const { w, move, add, send, date } = await setup();
  const fields = { [end]: [cell(move.id, null), cell(add.id, addDays(date, 2))] };
  const key = randomUUID();
  await status(await send(fields, key));
  const bad = randomUUID();
  const value = field === 'effectiveDate' ? addDays(date, 1) : w.b;
  await w.inTenant((tx) =>
    tx.execute(sql`INSERT INTO command_ledger (tenant_id,command_id,request_hash,response_status,response_body)
 SELECT tenant_id,${bad},request_hash,response_status,
   jsonb_set(response_body,${'{editRecords,1,' + field + '}'}::text[],to_jsonb(${value}::text))
 FROM command_ledger WHERE command_id=${key}`),
  );
  await replayMissing(await send(fields, bad));
});

const positionOrg = 'positionItems.orgId';

async function previewBatch(reference: Reference, revoked = false, extraFields: string[] = []) {
  const batch = await mixed([parentColumn, positionOrg, ...extraFields], reference);
  const { w, pt, effectiveDate, snapshot, edit, other } = batch;
  const state = async () => ({
    head: await w.stored(w.view.id),
    details: await snapshot(),
    audits: await w.itemAudits(w.view.id),
  });
  const before = await state();
  w.access.org = only(w.a, w.b, w.src, w.view.approvalSubjectOrgId);
  if (revoked) w.access.deniedButtons.add(editButton);
  const change = { [end]: [cell(pt, addDays(effectiveDate, 2))] };
  const reply = async (fields: Record<string, unknown>) => {
    const res = await edit({ ...change, ...fields });
    expect(await state()).toEqual(before);
    return [res.status, await res.text()] as const;
  };
  return { ...batch, x: other!, change, reply };
}

for (const revoked of [false, true]) {
  const button = revoked ? '已撤按钮' : '保留按钮';
  it.each(['unrelated', 'org', 'position'] as const)(
    `DEC-1520 ${button}，兼职混批 %s 引用隐藏组织与不存在逐字相同`,
    async (reference) => {
      const { w, position, org, x, reply } = await previewBatch(reference, revoked);
      const send = (id: string) => {
        const ref = { itemRef: id };
        const move = cell(id, w.a);
        if (reference === 'org') return reply({ [parentColumn]: [cell(org, ref), move] });
        const assign = { [positionOrg]: [cell(position, ref)] };
        return reply(reference === 'position' ? { ...assign, [parentColumn]: [move] } : assign);
      };
      const hidden = await send(x);
      const absent = await send(randomUUID());
      expect([hidden, absent]).toEqual([
        [400, notFound],
        [400, notFound],
      ]);
    },
  );

  it(`DEC-1520 ${button}，四个分区被编辑目标隐藏与不存在逐字相同`, async () => {
    const { w, position, x, est, transfer, employeeId, reply } = await previewBatch('unrelated', revoked);
    w.access.org = only(w.a, w.b, w.view.approvalSubjectOrgId);
    w.access.establishment = EMPTY_SCOPE;
    w.access.employment = onlyPeople(w.a, employeeId);
    for (const [field, id, value] of [
      ['orgItems.name', x, '合成组织改名'],
      ['positionItems.name', position, '合成职位改名'],
      ['establishmentItems.delta', est, 2],
      ['transferItems.departmentId', transfer, w.a],
    ] as const) {
      const send = (key: string) => reply({ [field]: [cell(key, value)] });
      const absent = await send(randomUUID());
      expect(await send(id), field).toEqual(absent);
      expect(absent[0], field).toBe(revoked ? 403 : 400);
      if (!revoked) expect(absent[1]).toBe(notFound.replace('partTimeItems', field.split('.')[0]!));
    }
  });
}

it('DEC-1520 无关职位指向可见的非新增组织行，解析失败不抢在审批按钮之前', async () => {
  const { position, existing, reply } = await previewBatch('unrelated', true);
  const [code] = await reply({ [positionOrg]: [cell(position, { itemRef: existing })] });
  expect(code).toBe(403);
});

it('DEC-1520 组织上级和职位所属组织都可改为可见的本单新增行', async () => {
  const { w, org, position, pt, x, change, edit, snapshot } = await previewBatch('position');
  w.access.org = only(w.a, w.b, w.src, w.sub, w.view.approvalSubjectOrgId);
  const parent = cell(org, { itemRef: x });
  const fields = {
    ...change,
    [parentColumn]: [parent],
    [positionOrg]: [cell(position, { itemRef: x })],
    [dept]: [cell(pt, { itemRef: x })],
  };
  await status(await edit(fields));
  expect((await snapshot()).values).toMatchObject({ ...fields, [parentColumn]: expect.arrayContaining([parent]) });
});

const transferTarget = 'orgItems.transferToOrgId';

for (const revoked of [false, true]) {
  const button = revoked ? '已撤按钮' : '保留按钮';
  it.each(['org', 'positionViaOrg'] as const)(
    `DEC-1524 ${button}，兼职经 %s 引用组织，转移目标隐藏与缺失逐字相同`,
    async (reference) => {
      const { w, org, x, reply } = await previewBatch(reference, revoked, [transferTarget]);
      const send = (id: string) =>
        reply({
          [transferTarget]: [cell(org, { itemRef: id })],
          [parentColumn]: [cell(id, w.a)],
        });
      const hidden = await send(x);
      const absent = await send(randomUUID());
      expect([hidden, absent]).toEqual([
        [400, notFound],
        [400, notFound],
      ]);
    },
  );
}

it('DEC-1524 同批原样提交停用行的可见转移目标并保存兼职结束日', async () => {
  const { w, org, other, pt, effectiveDate, edit, snapshot } = await mixed([transferTarget], 'stop');
  w.access.org = only(w.a, w.b, w.src, w.sub, w.view.approvalSubjectOrgId);
  const target = { [transferTarget]: [cell(other!, { itemRef: org })] };
  expect((await snapshot()).values).toMatchObject(target);
  const fields = { ...target, [end]: [cell(pt, addDays(effectiveDate, 2))] };
  await status(await edit(fields));
  expect((await snapshot()).values).toMatchObject(fields);
});
