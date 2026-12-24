/** AC-OA-02（DEC-644 A-12）：在生效日叠加本单的主职调动和逐条兼职变化。 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { FORM_ID, TRANSFER_TYPE } from './AC-OA-11cb-support.js';
import { BASE, expectError } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { ptCrudWorld, type PtCrudWorld } from './AC-OA-pt-crud-support.js';

const testDb = useTestDb();
const missing = 'ORG_ADJUSTMENT_HEAD_NOT_IN_ORG';

async function setup(target: 'a' | 'b' | 'new') {
  const w = await ptCrudWorld(testDb().db, 'oa02-pt');
  const id = await w.draft();
  const head = { personInChargeId: w.employeeId, transferOldHeadSubordinates: false, adjustNewHeadManager: false };
  const org =
    target === 'new' ? newOrg(w.b, head) : { entry: 'detail.change', adjustType: 2, targetOrgId: w[target], ...head };
  const item = (await w.item(id, org)).items[0]!;
  return { w, id, employeeId: w.employeeId, departmentItemId: item.id };
}

async function rejected(w: PtCrudWorld, id: string) {
  expect((await w.checked(id)).errors).toMatchObject([{ section: 'org', reason: missing }]);
  const ifMatch = (await w.stored(id))!.revision;
  await expectError(
    await w.call('POST', `${BASE}/${id}/submit`, { ifMatch, body: {} }),
    400,
    'VALIDATION_FAILED',
    missing,
  );
}

it.each(['新增', '转移', '新组织'])('AC-OA-02 %s兼职调入新负责人所在组织，整单通过', async (mode) => {
  const { w, id, employeeId, departmentItemId } = await setup(mode === '新组织' ? 'new' : 'b');
  expect((await w.checked(id)).errors).toMatchObject([{ reason: missing }]);
  const change = mode === '转移' ? { operation: 3, partTimeRecordId: await w.record(w.a) } : { operation: 1 };
  const target = mode === '新组织' ? { departmentItemId } : { departmentId: w.b };
  await w.added(id, { employeeId, ...change, ...target });
  expect((await w.checked(id)).errors).toEqual([]);
});

it.each([2, 3])('AC-OA-02 操作 %i 移除唯一兼职时拒绝，保留另一条同部门兼职时通过', async (operation) => {
  const { w, id, employeeId } = await setup('b');
  const partTimeRecordId = await w.record(w.b);
  expect((await w.checked(id)).valid).toBe(true);
  await w.added(id, { employeeId, partTimeRecordId, operation, ...(operation === 3 && { departmentId: w.a }) });
  await rejected(w, id);
  await w.record(w.b);
  expect((await w.checked(id)).errors).toEqual([]);
});

it('AC-OA-02 生效日提前到原兼职结束日当天，该兼职仍有效', async () => {
  const { w, id, employeeId } = await setup('b');
  const row = await w.added(id, { employeeId, operation: 2, partTimeRecordId: await w.record(w.b) });
  const res = await w.patch(id, { effectiveDate: row.endDate }, (await w.stored(id))!.revision);
  expect(res.status, await res.clone().text()).toBe(200);
  expect((await w.checked(id)).errors).toEqual([]);
});

it('AC-OA-02 结束兼职但仍有主职时通过，再调出主职后拒绝', async () => {
  const { w, id, employeeId } = await setup('a');
  await w.added(id, { employeeId, operation: 2, partTimeRecordId: await w.record(w.a) });
  expect((await w.checked(id)).errors).toEqual([]);
  const body = { employeeId, department: { orgId: w.b }, formId: FORM_ID, transferTypeCode: TRANSFER_TYPE };
  const ifMatch = (await w.stored(id))!.revision;
  const res = await w.call('POST', `${BASE}/${id}/transfer-items`, { ifMatch, body });
  expect(res.status, await res.clone().text()).toBe(201);
  await rejected(w, id);
});

it.each([1, 2])('AC-OA-02 跟随暂存来源的操作 %i 不改变负责人归属', async (operation) => {
  const { w, id, employeeId } = await setup('b');
  const staged = (await w.item(id, newOrg(w.a, { isStaged: true }))).items.at(-1)!.id;
  const target = operation === 1 ? { departmentId: w.b } : { partTimeRecordId: await w.record(w.b) };
  const row = await w.added(id, { employeeId, operation, ...target });
  await w.inTenant((tx) =>
    tx.execute(sql`UPDATE org_adjustment_part_time_items
      SET generated_by_item_id=${staged} WHERE id=${row.id}`),
  );
  expect((await w.checked(id)).errors).toMatchObject(operation === 1 ? [{ section: 'org', reason: missing }] : []);
});
