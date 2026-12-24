/** FE-R2e2-4c0（DEC-1481 / DEC-1483）调动明细的读写、审批披露与盲审。 */
import { randomUUID } from 'node:crypto';
import { ORG_ADJUSTMENT_FORM_FIELDS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { orgAdjustmentSnapshot } from '../../apps/api/src/modules/org-adjustment/snapshot.js';
import { setup as headWorld, storedRows } from './AC-OA-02-05-support.js';
import { FORM_ID, TRANSFER_TYPE, transferWorld, type TransferWorld } from './AC-OA-11cb-support.js';
import { deactivationWorld } from './AC-OA-33-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { BASE, expectError } from './AC-OA-head-support.js';

const testDb = useTestDb();
const REASON = 'transferItems.reasonCode';
const EMPLOYEE = 'transferItems.employeeId';
const filled = { reasonCode: 'lateral' };
const typeAndForm = { transferTypeCode: TRANSFER_TYPE, formId: FORM_ID };

async function draft(label: string, nodes = oaNodes()) {
  const w = await transferWorld(testDb().db, label, { nodes });
  const { id } = await w.created(w.headBody({ adjustmentRange: [w.a, w.b] }));
  const employeeId = await w.staff(w.a);
  const body = w.transferBody(employeeId, { orgId: w.b });
  const save = async () => (await w.transfer(id, { ...body, ...filled })).items[0]!.id;
  const read = (user = w.hr.id) => w.call('GET', `${BASE}/${id}/items/transfer`, {}, user);
  const snapshot = () => w.inTenant((tx) => orgAdjustmentSnapshot(tx, w.tenant.id, id));
  const stored = async () => ({ state: await w.state(id), rows: await storedRows(w, id) });
  return { w, id, body, employeeId, save, read, snapshot, stored };
}

async function rowOf(response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  const result = (await response.json()) as { items: Record<string, unknown>[] };
  expect(result).not.toHaveProperty('previous');
  expect(result).not.toHaveProperty('positions');
  expect(result.items).toHaveLength(1);
  const row = result.items[0]!;
  for (const key of [
    'tenantId',
    'adjustmentId',
    'execPhase',
    'createdBusinessId',
    'inPlaceBusinessId',
    'linkageVersionId',
  ])
    expect(row).not.toHaveProperty(key);
  return row;
}

it('DEC-1481 A1 撤原因查看权后，改其他列与读取仍返回类型、表单，不带原因键', async () => {
  const { w, id, employeeId, save, read } = await draft('4c0-hide-reason');
  const itemId = await save();
  w.access.hiddenFields.add(REASON);
  w.access.deniedFields.add(REASON);
  for (const res of [await w.patchTransfer(id, itemId, { directManagerId: await w.staff(w.b) }), await read()]) {
    const row = await rowOf(res);
    expect(row).toMatchObject({ employeeId, ...typeAndForm });
    expect(row).not.toHaveProperty('reasonCode');
  }
});

it('DEC-1481 A2 撤员工查看权后，改原因与读取均只保留原因，不给员工、类型或表单占位', async () => {
  const { w, id, body, read } = await draft('4c0-hide-employee');
  const itemId = (await w.transfer(id, body)).items[0]!.id;
  w.access.hiddenFields.add(EMPLOYEE);
  w.access.deniedFields.add(EMPLOYEE);
  for (const res of [await w.patchTransfer(id, itemId, filled), await read()]) {
    const row = await rowOf(res);
    expect(row).toMatchObject(filled);
    for (const key of ['employeeId', 'transferTypeCode', 'formId']) expect(row).not.toHaveProperty(key);
  }
});

it('DEC-1481 A3 原因只读，禁止带原因新增，仍能新增和修改无原因行', async () => {
  const { w, id, body, stored } = await draft('4c0-add');
  w.access.deniedFields.add(REASON);
  const before = await stored();
  await expectError(await w.addTransfer(id, { ...body, ...filled }), 403, 'FORBIDDEN');
  expect(await stored()).toEqual(before);
  const itemId = (await w.transfer(id, body)).items[0]!.id;
  const directManagerId = await w.staff(w.b);
  expect(await rowOf(await w.patchTransfer(id, itemId, { directManagerId }))).toMatchObject({ directManagerId });
});

it.each(['修改', '清空', '删除', '刷新'] as const)('DEC-1481 A3 原因只读，%s被拒，行和版本不变', async (action) => {
  const { w, id, save, stored } = await draft('4c0-readonly');
  const itemId = await save();
  const before = await stored();
  w.access.deniedFields.add(REASON);
  const actions = {
    修改: () => w.patchTransfer(id, itemId, { reasonCode: 'promotion' }),
    清空: () => w.patchTransfer(id, itemId, { reasonCode: null }),
    删除: () => w.deleteTransfer(id, itemId),
    刷新: () => w.rebaseItem(id, itemId, undefined, 'transfer'),
  };
  await expectError(await actions[action](), 403, 'FORBIDDEN');
  expect(await stored()).toEqual(before);
});

it('DEC-1483 A4 撤原因编辑权后提交被拒，恢复后可提交，驳回再撤权不能重提', async () => {
  const { w, id, save, stored } = await draft('4c0-submit');
  await save();
  const before = await stored();
  expect(before.state.approval).toBe(0);
  w.access.deniedFields.add(REASON);
  await expectError(await w.submit(id), 403, 'FORBIDDEN');
  expect(await stored()).toEqual(before);
  w.access.deniedFields.clear();
  await w.submitted(id);
  await w.acted(id, w.hrbp, 'reject');
  const rejected = await stored();
  w.access.deniedFields.add(REASON);
  await expectError(await w.instanceAction(id, 'resubmit'), 403, 'FORBIDDEN');
  expect(await stored()).toEqual(rejected);
});

it('DEC-1483 A4 删除后撤原因编辑权，同键重放按原行重新鉴权', async () => {
  const { w, id, save, stored } = await draft('4c0-replay');
  const itemId = await save();
  const options = { ifMatch: await w.revisionOf(id), idempotencyKey: randomUUID() };
  const remove = () => w.call('DELETE', `${BASE}/${id}/transfer-items/${itemId}`, options);
  expect((await remove()).status).toBe(200);
  const deleted = await stored();
  expect(deleted.rows).toEqual([]);
  w.access.deniedFields.add(REASON);
  await expectError(await remove(), 403, 'FORBIDDEN');
  expect(await stored()).toEqual(deleted);
});

it('DEC-1481 A5 仅有原因的行进入静态快照，空行、类型、表单都不计入变化', async () => {
  const { w, id, body, snapshot } = await draft('4c0-snapshot');
  await w.transfer(id, body);
  const empty = await snapshot();
  expect(Object.keys(empty.values)).not.toContain(REASON);
  expect(empty.changedFields).not.toContain(REASON);
  const next = w.transferBody(await w.staff(w.a), { orgId: w.b }, filled);
  const itemId = (await w.transfer(id, next)).items[0]!.id;
  const mixed = await snapshot();
  expect(mixed.values[REASON]).toEqual([{ itemId, value: filled.reasonCode }]);
  expect(mixed.changedFields).toContain(REASON);
  for (const key of Object.keys(typeAndForm)) {
    expect(Object.keys(mixed.values)).not.toContain(`transferItems.${key}`);
    expect(mixed.changedFields).not.toContain(`transferItems.${key}`);
  }
});

async function inReview(nodeChecked: boolean, canView: boolean, hasReason = true) {
  const formFields = ORG_ADJUSTMENT_FORM_FIELDS.filter((code) => nodeChecked || code !== REASON);
  const nodes = oaNodes([{ formFields }, { formFields }]);
  const { w, id, body, read } = await draft('4c0-approval', nodes);
  const itemId = (await w.transfer(id, hasReason ? { ...body, ...filled } : body)).items[0]!.id;
  await w.submitted(id);
  if (!canView) w.access.hiddenByUser.set(w.hrbp.userId, new Set([REASON]));
  // 只走审批人披露入口，排除同时拥有 HR 对象查看权的场景。
  w.access.viewDenied = true;
  const detail = await w.detail((await w.instance(id)).id, w.hrbp.userId);
  const row = await rowOf(await read(w.hrbp.userId));
  expect(row).toMatchObject({ id: itemId, ...typeAndForm });
  if (nodeChecked && canView && hasReason) {
    expect(detail.form.values[REASON]).toEqual([{ itemId, value: filled.reasonCode }]);
    expect(row).toMatchObject(filled);
  } else {
    expect(Object.keys(detail.form.values)).not.toContain(REASON);
    expect(JSON.stringify(detail)).not.toContain(filled.reasonCode);
    expect(row).not.toHaveProperty('reasonCode');
  }
  return { w, id };
}

for (const action of ['approve', 'reject'] as const) {
  it.each([true, false])(`DEC-1483 A6① / A7 节点勾选=%s，无原因查看权时 ${action} 转异常管理员`, async (checked) => {
    const { w, id } = await inReview(checked, false);
    await expectError(await w.act(id, w.hrbp, action), 403, 'FORBIDDEN', 'APPROVAL_BLIND_REVIEW');
    expect((await w.instance(id)).tasks.filter((task) => task.status === 'pending')).toEqual([
      expect.objectContaining({ nodeKey: 'n1', assigneeUserId: w.exceptionAdmin, origin: 'blind_review' }),
    ]);
    expect((await w.state(id)).approval).toBe(1);
  });

  it(`DEC-1483 A6② / A7 旧节点未勾原因，有查看权时隐藏原因但可 ${action}`, async () => {
    const { w, id } = await inReview(false, true);
    await w.acted(id, w.hrbp, action);
  });
}

it('DEC-1483 A6③ 节点已勾且有查看权，审批详情与明细均可见原因，可同意', async () => {
  const { w, id } = await inReview(true, true);
  await w.acted(id, w.hrbp, 'approve');
});

it('DEC-1483 A6 即使流程配置了原因编辑，审批人也不能改原因', async () => {
  const { w, id, save, stored } = await draft('4c0-edit', oaNodes([{ editableFields: [REASON] }]));
  const itemId = await save();
  await w.submitted(id);
  const before = await stored();
  const fields = { [REASON]: [{ itemId, value: 'promotion' }] };
  await expectError(await w.act(id, w.hrbp, 'edit', { fields }), 400, 'VALIDATION_FAILED');
  expect(await stored()).toEqual(before);
});

it('DEC-1483 A7 旧节点无原因查看权，未填原因仍可同意', async () => {
  const { w, id } = await inReview(false, false, false);
  await w.acted(id, w.hrbp, 'approve');
});

it.each([{ transferTypeCode: 'in_department' }, { formId: 'TenantBase.TransferMultiFormView' }])(
  'DEC-1483 A7b 没有员工编辑权，单独改 %j 被拒，行和版本不变',
  async (patch) => {
    const { w, id, save, stored } = await draft('4c0-type');
    const itemId = await save();
    const before = await stored();
    w.access.deniedFields.add(EMPLOYEE);
    await expectError(await w.patchTransfer(id, itemId, patch), 403, 'FORBIDDEN');
    expect(await stored()).toEqual(before);
  },
);

async function executeGenerated(w: TransferWorld, id: string, count: number) {
  const rows = await storedRows(w, id);
  expect(rows).toHaveLength(count);
  for (const row of rows) {
    expect(row.generated_by_item_id).toBeTruthy();
    expect(row.reason_code).toBeNull();
  }
  w.access.deniedFields.add(REASON);
  w.access.hiddenFields.add(REASON);
  await w.submitted(id);
  await w.acted(id, w.hrbp, 'approve');
  await w.acted(id, w.head, 'approve');
  expect((await w.run()).completed).toEqual([id]);
  expect((await w.transferRows(id)).map((row) => row.execution_result)).toEqual(Array(count).fill(1));
}

it('DEC-1483 A8 负责人联动生成行无原因，缺原因权限仍能提交和执行', async () => {
  const { w, view, headChange } = await headWorld(testDb().db, '4c0-head');
  await w.item(view.id, headChange());
  await executeGenerated(w, view.id, 3);
});

it('DEC-1483 A8 停用转移生成行无原因，缺原因权限仍能提交和执行', async () => {
  const w = await deactivationWorld(testDb().db, '4c0-stop');
  await w.hireIn(w.src);
  expect((await w.addStop()).status).toBe(201);
  await executeGenerated(w, w.view.id, 1);
});
