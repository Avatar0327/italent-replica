/** AC-OA-08 / 19 / 27 / 42：兼职明细披露与整单校验共用行可见性。 */
import { orgAdjustmentPositionItems, sql } from '@italent/db';
import { addDays, ORG_ADJUSTMENT_SECTION_FIELDS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { bumpPartTimeRevision } from '../../apps/api/src/modules/employment/part-time/store.js';
import { loadOrgContent } from '../../apps/api/src/modules/org-adjustment/content.js';
import { readDetail, readItems } from '../../apps/api/src/modules/org-adjustment/detail.js';
import { orgAdjustmentDisclosure } from '../../apps/api/src/modules/org-adjustment/disclosure.js';
import { envelopeViewForViewer } from '../../apps/api/src/modules/org-adjustment/hidden-rows.js';
import { orgAdjustmentSnapshot } from '../../apps/api/src/modules/org-adjustment/snapshot.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { BASE, expectError, only, onlyPeople } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { ptCrudWorld, type PtCrudWorld } from './AC-OA-pt-crud-support.js';
import { positionItem } from './AC-OA-pt-position-support.js';
import { approvalFixture, reader, type ItemsView } from './AC-OA-read-support.js';

const testDb = useTestDb();
const out = 'ORG_ADJUSTMENT_OUT_OF_RANGE';
const execution = { executionResult: null, executionReason: null, executionMessage: null };
const summary = {
  section: 'org',
  reason: 'ORG_ADJUSTMENT_HIDDEN_ROW_INVALID',
  message: '有无权查看的明细行未通过校验',
};

async function section(w: PtCrudWorld, id: string, user?: string) {
  const res = await reader(w).itemsRes(id, 'partTime', user);
  expect(res.status, await res.clone().text()).toBe(200);
  return res.json() as Promise<ItemsView>;
}

const changed = (w: PtCrudWorld, id: string) =>
  w.inTenant((tx) =>
    bumpPartTimeRevision(tx, { tenantId: w.tenant.id }, { id, employeeId: w.employeeId, revision: 1 }),
  );

it('AC-OA-08 三种操作按列读回，引用沿用字段权，整区无查看权时 404', async () => {
  const w = await ptCrudWorld(testDb().db, 'pt-read');
  const id = await w.draft();
  const departmentItemId = (await w.item(id, newOrg(w.a))).items[0]!.id;
  const position = await positionItem(w, id, { orgItemId: departmentItemId });
  const employeeId = w.employeeId;
  const add = await w.added(id, { employeeId, operation: 1, departmentItemId, positionItemId: position!.id });
  const end = await w.added(id, { employeeId, operation: 2, partTimeRecordId: await w.record(w.a) });
  const move = await w.added(id, {
    employeeId,
    operation: 3,
    partTimeRecordId: await w.record(w.b),
    departmentId: w.a,
  });
  const endDate = addDays(w.head().effectiveDate, -1);
  const common = { ...execution, employeeId, positionId: null };
  const expected = [
    {
      ...common,
      id: add.id,
      seq: 1,
      operation: 1,
      partTimeRecordId: null,
      endDate: null,
      departmentId: { itemRef: departmentItemId },
      positionId: { itemRef: position!.id },
    },
    {
      ...common,
      id: end.id,
      seq: 2,
      operation: 2,
      partTimeRecordId: end.partTimeRecordId,
      departmentId: null,
      endDate,
    },
    {
      ...common,
      id: move.id,
      seq: 3,
      operation: 3,
      partTimeRecordId: move.partTimeRecordId,
      departmentId: w.a,
      endDate,
    },
  ];
  expect(await section(w, id)).toEqual({ adjustmentId: id, section: 'partTime', hiddenRowCount: 0, items: expected });
  const snapshot = await w.inTenant((tx) => orgAdjustmentSnapshot(tx, w.tenant.id, id));
  expect(snapshot.values['partTimeItems.count']).toBe(3);
  for (const code of ORG_ADJUSTMENT_SECTION_FIELDS.partTimeItems) {
    const key = code.split('.')[1]! as keyof (typeof expected)[number];
    expect(snapshot.changedFields).toContain(code);
    expect(snapshot.values[code]).toEqual(
      expected.flatMap((row) => (row[key] == null ? [] : [{ itemId: row.id, value: row[key] }])),
    );
  }
  w.access.hiddenFields.add('partTimeItems.positionId');
  for (const row of (await section(w, id)).items) expect(row).not.toHaveProperty('positionId');
  w.access.hiddenFields = new Set(ORG_ADJUSTMENT_SECTION_FIELDS.partTimeItems);
  expect((await reader(w).detail(id)).sections).not.toHaveProperty('partTime');
  await expectError(await reader(w).itemsRes(id, 'partTime'), 404, 'NOT_FOUND');
  await changed(w, end.partTimeRecordId!);
  expect((await w.checked(id)).errors).toContainEqual(summary);
  expect(JSON.stringify(await w.checked(id))).not.toContain(end.id);
});

it('AC-OA-27 目标、原部门、员工、新组织引用各隐藏一行，详情和校验均不带出隐藏内容', async () => {
  const w = await ptCrudWorld(testDb().db, 'pt-hidden');
  const id = await w.draft([w.a]);
  const restricted = await w.org('隐藏子部门', w.a);
  const departmentItemId = (await w.item(id, newOrg(restricted))).items[0]!.id;
  const employeeId = w.employeeId;
  const outsider = (await w.person('范围外员工', w.b)).employeeId;
  const partTimeRecordId = await w.record(restricted);
  const visible = await w.added(id, { operation: 1, employeeId, departmentId: w.a });
  const hidden = [
    await w.added(id, { operation: 1, employeeId, departmentId: restricted }),
    await w.added(id, { operation: 3, employeeId, departmentId: w.a, partTimeRecordId }),
    await w.added(id, { operation: 1, employeeId: outsider, departmentId: w.a }),
    await w.added(id, { operation: 1, employeeId, departmentItemId }),
  ];
  await changed(w, partTimeRecordId);
  expect((await w.checked(id)).errors).toMatchObject([
    { section: 'partTime', itemId: hidden[1]!.id, reason: 'ORG_ADJUSTMENT_BASELINE_CHANGED' },
  ]);
  w.access.org = only(w.a, w.subject);
  w.access.employment = onlyPeople(w.a, employeeId);
  const detail = await reader(w).detail(id);
  expect(detail.sections.partTime).toEqual({ count: 1, hiddenRowCount: 4 });
  const rows = await section(w, id);
  expect(rows.hiddenRowCount).toBe(4);
  expect(rows.items.map((row) => row.id)).toEqual([visible.id]);
  const check = await w.checked(id);
  expect(check.errors).toEqual([summary]);
  const text = JSON.stringify([detail, rows, check]);
  for (const secret of [restricted, outsider, departmentItemId, partTimeRecordId, ...hidden.map((row) => row.id)])
    expect(text).not.toContain(secret);
  w.access.employment = EMPTY_SCOPE;
  expect((await reader(w).detail(id)).sections).not.toHaveProperty('partTime');
  expect(await section(w, id)).toMatchObject({ items: [], hiddenRowCount: 5 });
});

it.each([1, 2])(
  'AC-OA-42 操作 %i 的目标或原部门越界，缩范围拒绝且不改行与版本，整单按来源字段裁剪',
  async (operation) => {
    const w = await ptCrudWorld(testDb().db, 'pt-range');
    const id = await w.draft();
    const input = operation === 1 ? { departmentId: w.b } : { partTimeRecordId: await w.record(w.b) };
    const row = await w.added(id, { employeeId: w.employeeId, operation, ...input });
    const before = await w.state(id);
    const patch = () => w.patch(id, { adjustmentRange: [w.a] }, before.revision);
    const res = await patch();
    await expectError(res, 400, 'VALIDATION_FAILED', out);
    const miss = { section: 'partTime', itemId: row.id, ...(operation === 1 && { orgId: w.b }) };
    if (operation === 2) expect(await res.clone().text()).not.toContain('"orgId"');
    expect(await res.json()).toMatchObject({ error: { details: { items: [miss] } } });
    expect(await w.state(id)).toEqual(before);
    w.access.hiddenFields.add('partTimeItems.departmentId');
    const masked = await patch();
    await expectError(masked, 400, 'VALIDATION_FAILED', out);
    expect(await masked.text()).not.toContain(w.b);
    w.access.hiddenFields.clear();
    // 模拟已有明细在生效日落到调整范围外。
    await w.inTenant((tx) =>
      tx.execute(sql`DELETE FROM org_adjustment_range_orgs WHERE adjustment_id=${id} AND org_id=${w.b}`),
    );
    expect((await w.checked(id)).errors).toMatchObject([{ ...miss, reason: out }]);
    if (operation === 2) expect((await w.checked(id)).errors[0]).not.toHaveProperty('orgId');
    const ifMatch = before.revision;
    const submit = () => w.call('POST', `${BASE}/${id}/submit`, { ifMatch, body: {} });
    await expectError(await submit(), 400, 'VALIDATION_FAILED', out);
    w.access.hiddenFields.add('partTimeItems.departmentId');
    const check = await w.checked(id);
    expect(check.errors[0]).not.toHaveProperty('orgId');
    expect(check.errors[0]).not.toHaveProperty('field');
    expect(JSON.stringify(check)).not.toContain(w.b);
    w.access.org = only(w.a, w.subject);
    expect((await w.checked(id)).errors).toEqual([summary]);
    const stored = await w.stored(id);
    const rejected = await submit();
    expect(rejected.status).toBe(404);
    expect(await rejected.clone().text()).toBe('{"error":{"code":"NOT_FOUND","message":"组织调整明细不存在"}}');
    expect(await w.stored(id)).toEqual(stored);
    expect(await rejected.text()).not.toContain(row.id);
  },
);

it('AC-OA-27 审批节点与当前字段权取交集，整区未披露时折叠错误', async () => {
  const w = await ptCrudWorld(testDb().db, 'pt-node');
  const id = await w.draft();
  const row = await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId: w.b });
  const userId = await w.member('合成审批人');
  const instance = await approvalFixture(w, id, userId, [
    'subject',
    'partTimeItems.operation',
    'partTimeItems.employeeId',
  ]);
  const ctx = { userId, tenantId: w.tenant.id, timezone: 'Asia/Shanghai' };
  const envelope = () => w.inTenant((tx) => envelopeViewForViewer(tx, w, ctx, id, true));
  w.access.hiddenFields.add('partTimeItems.employeeId');
  w.access.viewDenied = true;
  w.access.org = w.access.employment = EMPTY_SCOPE;
  expect((await section(w, id, userId)).items).toEqual([{ id: row.id, seq: 1, operation: 1, ...execution }]);
  expect((await envelope()).hidden.has(row.id)).toBe(false);
  const form = async () => {
    const response = await w.call('GET', `/api/tenant/approval/instances/${instance}`, {}, userId);
    expect(response.status, await response.clone().text()).toBe(200);
    return ((await response.json()) as { form: { values: Record<string, unknown> } }).form.values;
  };
  const values = await form();
  expect(values['partTimeItems.operation']).toEqual([{ itemId: row.id, value: 1 }]);
  expect(JSON.stringify(values)).not.toContain(w.employeeId);
  expect(JSON.stringify(values)).not.toContain(w.b);
  w.access.hiddenFields.add('partTimeItems.operation');
  expect((await envelope()).hidden.has(row.id)).toBe(true);
  expect(JSON.stringify(await form())).not.toContain(row.id);
  await expectError(await reader(w).itemsRes(id, 'partTime', userId), 404, 'NOT_FOUND');
});

it('AC-OA-19 办理份带兼职时保留原值，老形状缺键时返回空分区，不补查现值', async () => {
  const w = await ptCrudWorld(testDb().db, 'pt-frozen');
  const id = await w.draft();
  const tenantId = w.tenant.id;
  const first = await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId: w.a });
  const frozen = (await w.inTenant((tx) => loadOrgContent(tx, tenantId, id)))!;
  await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId: w.b });
  const legacy = { ...frozen };
  Reflect.deleteProperty(legacy, 'partTimes');
  await w.inTenant(async (tx) => {
    const ctx = { tenantId, userId: w.hr.id, timezone: 'Asia/Shanghai' };
    const view = await orgAdjustmentDisclosure(tx, w, ctx, id);
    for (const source of [frozen, legacy]) {
      const disclosure = { ...view, source, orgScope: null, employmentScope: null };
      const detail = await readDetail(tx, tenantId, disclosure);
      expect(detail.sections.partTime).toEqual(source === frozen ? { count: 1, hiddenRowCount: 0 } : undefined);
      const result = await readItems(tx, tenantId, disclosure, 'partTime');
      expect(result.items).toMatchObject(source === frozen ? [{ id: first.id, departmentId: w.a }] : []);
    }
  });
});

it('AC-OA-42 申请人看不到兼职行时，缩范围 400 只返回折叠汇总', async () => {
  const w = await ptCrudWorld(testDb().db, 'pt-hidden-head');
  const id = await w.draft();
  const row = await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId: w.b });
  const before = await w.state(id);
  w.access.employment = EMPTY_SCOPE;
  const res = await w.patch(id, { adjustmentRange: [w.a] }, before.revision);
  await expectError(res, 400, 'VALIDATION_FAILED', summary.reason);
  expect(await res.clone().json()).toEqual({
    error: {
      code: 'VALIDATION_FAILED',
      message: summary.message,
      details: { reason: summary.reason, items: [summary] },
    },
  });
  for (const value of [row.id, w.b, w.employeeId]) expect(await res.clone().text()).not.toContain(value);
  expect(await w.state(id)).toEqual(before);
});

it('AC-OA-27 完全不能打开申请单时，信封包含全部隐藏兼职行', async () => {
  const w = await ptCrudWorld(testDb().db, 'pt-denied');
  const id = await w.draft();
  const row = await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId: w.a });
  const userId = await w.member('合成无权用户');
  const ctx = { tenantId: w.tenant.id, userId, timezone: 'Asia/Shanghai' };
  w.access.viewDenied = true;
  await expectError(await reader(w).detailRes(id, userId), 404, 'NOT_FOUND');
  const view = await w.inTenant((tx) => envelopeViewForViewer(tx, w, ctx, id));
  expect(view.hidden).toEqual(new Set([row.id]));
  expect(view.fields).toEqual(new Set());
});

async function positionRef(w: PtCrudWorld, id: string, fields: { orgId: string; generatedByItemId: string }) {
  const [row] = await w.inTenant((tx) =>
    tx
      .insert(orgAdjustmentPositionItems)
      .values({ tenantId: w.tenant.id, adjustmentId: id, seq: 1, adjustType: 1, name: '合成职位', ...fields })
      .returning({ id: orgAdjustmentPositionItems.id }),
  );
  return row!.id;
}

it.each(['组织范围', '整个职位分区'])('AC-OA-27 %s 隐藏职位时，引用它的兼职整行及基线错误一起隐藏', async (cause) => {
  const w = await ptCrudWorld(testDb().db, 'pt-hidden-position');
  const id = await w.draft([w.a]);
  const restricted = await w.org('职位所在子部门', w.a);
  const { id: positionItemId, move } = await positionItem(w, id, { orgId: w.a });
  const partTimeRecordId = await w.record(w.a);
  const employeeId = w.employeeId;
  const visible = await w.added(id, { operation: 1, employeeId, departmentId: w.a });
  const row = await w.added(id, { operation: 3, employeeId, partTimeRecordId, positionItemId, departmentId: w.a });
  await move(restricted);
  await changed(w, partTimeRecordId);
  const ctx = { userId: w.hr.id, tenantId: w.tenant.id, timezone: 'Asia/Shanghai' };
  const envelope = () => w.inTenant((tx) => envelopeViewForViewer(tx, w, ctx, id));
  expect((await envelope()).hidden.has(row.id)).toBe(false);
  expect((await w.checked(id)).errors).toContainEqual(expect.objectContaining({ itemId: row.id }));
  if (cause === '组织范围') w.access.org = only(w.a, w.subject);
  else w.access.hiddenFields = new Set(ORG_ADJUSTMENT_SECTION_FIELDS.positionItems);
  const detail = await reader(w).detail(id);
  const rows = await section(w, id);
  const check = await w.checked(id);
  expect(detail.sections).not.toHaveProperty('position');
  expect(detail.sections.partTime).toEqual({ count: 1, hiddenRowCount: 1 });
  expect(rows.hiddenRowCount).toBe(1);
  expect(rows.items.map((entry) => entry.id)).toEqual([visible.id]);
  expect(check.errors).toEqual([summary]);
  expect((await envelope()).hidden).toEqual(new Set([positionItemId, row.id]));
  const text = JSON.stringify([detail, rows, check]);
  for (const secret of [restricted, row.id, positionItemId, partTimeRecordId]) expect(text).not.toContain(secret);
});

it.each(['暂存组织', '跟随暂存的职位', '暂存组织下的职位'])('AC-OA-42 普通兼职引用%s按兼职行报错', async (target) => {
  const w = await ptCrudWorld(testDb().db, 'pt-staged-ref');
  const id = await w.draft();
  const staged = (await w.item(id, newOrg(w.a, { isStaged: true }))).items[0]!.id;
  const input =
    target === '跟随暂存的职位'
      ? { departmentId: w.a, positionItemId: await positionRef(w, id, { orgId: w.a, generatedByItemId: staged }) }
      : {
          departmentItemId: staged,
          ...(target === '暂存组织下的职位' && {
            positionItemId: (await positionItem(w, id, { orgItemId: staged })).id,
          }),
        };
  const row = await w.added(id, { operation: 1, employeeId: w.employeeId, ...input });
  const check = await w.checked(id);
  expect(check.errors.filter((issue) => issue.section === 'partTime')).toMatchObject([
    { itemId: row.id, reason: 'ORG_ADJUSTMENT_STAGED_REFERENCE' },
  ]);
});

it('AC-OA-42 跟随暂存的生成行跳过基线和越界，改头仍复核全量', async () => {
  const w = await ptCrudWorld(testDb().db, 'pt-staged-generated');
  const id = await w.draft();
  const staged = (await w.item(id, newOrg(w.a, { isStaged: true }))).items[0]!.id;
  const partTimeRecordId = await w.record(w.b);
  const row = await w.added(id, { operation: 2, employeeId: w.employeeId, partTimeRecordId });
  await w.inTenant((tx) =>
    tx.execute(sql`UPDATE org_adjustment_part_time_items
    SET generated_by_item_id=${staged} WHERE id=${row.id}`),
  );
  await changed(w, partTimeRecordId);
  const before = await w.state(id);
  const patch = await w.patch(id, { adjustmentRange: [w.a] }, before.revision);
  await expectError(patch, 400, 'VALIDATION_FAILED', out);
  expect(await patch.json()).toMatchObject({
    error: { details: { items: [{ section: 'partTime', itemId: row.id }] } },
  });
  expect(await w.state(id)).toEqual(before);
  await w.inTenant((tx) =>
    tx.execute(sql`DELETE FROM org_adjustment_range_orgs WHERE adjustment_id=${id} AND org_id=${w.b}`),
  );
  expect(await w.checked(id)).toEqual({ valid: true, errors: [], warnings: [] });
});

it('AC-OA-42 F-798 R1 只有职位明细改挂暂存组织，正式部门的兼职行仍报暂存引用', async () => {
  const w = await ptCrudWorld(testDb().db, 'pt-staged-position');
  const id = await w.draft();
  const staged = (await w.item(id, newOrg(w.a, { isStaged: true }))).items[0]!.id;
  const { id: positionItemId } = await positionItem(w, id, { orgId: w.a });
  const row = await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId: w.a, positionItemId });
  const options = { ifMatch: (await w.state(id)).revision, body: { orgItemId: staged } };
  await w.json(await w.call('PATCH', `${BASE}/${id}/position-items/${positionItemId}`, options));
  expect(await w.rows(id)).toMatchObject([{ id: row.id, departmentId: w.a, departmentItemId: null, positionItemId }]);
  const { errors } = await w.checked(id);
  const target = { section: 'partTime', itemId: row.id };
  expect(errors).toContainEqual(expect.objectContaining({ ...target, reason: 'ORG_ADJUSTMENT_STAGED_REFERENCE' }));
  expect(errors).toContainEqual(expect.objectContaining({ ...target, reason: 'VALIDATION_FAILED' }));
});
