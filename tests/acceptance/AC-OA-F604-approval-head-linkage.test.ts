import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { setup, storedRows } from './AC-OA-02-05-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { bodyOf, expectError, onlyPeople } from './AC-OA-head-support.js';
import { cloneStaff } from './AC-OA-exec-support.js';
import { newOrg, rename } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const ADJUST = 'orgItems.adjustNewHeadManager';
const MANAGER = 'orgItems.newHeadManagerId';
const TRANSFER = 'orgItems.transferOldHeadSubordinates';
const HEAD = 'orgItems.personInChargeId';
const ok = async (res: Response) => expect(res.status, await res.clone().text()).toBe(200);
const base = (label: string, editableFields: string[], editMode: 'separate' | 'with_approve' = 'separate') =>
  setup(testDb().db, label, { nodes: oaNodes([{ editableFields, editMode }]) });

async function submitted(label: string, editable = [ADJUST, MANAGER, TRANSFER, HEAD]) {
  const c = await base(label, editable);
  const id = c.view.id;
  const itemId = (await c.w.item(id, c.headChange())).items[0]!.id;
  await c.w.submitted(id);
  return { ...c, id, itemId };
}

type Ctx = Awaited<ReturnType<typeof submitted>>;
const patch = (itemId: string, value: unknown) => [{ itemId, value }];
const edit = (c: Ctx, fields: Record<string, unknown>) => c.w.act(c.id, c.w.hrbp, 'edit', { fields });
const state = async ({ w, id }: Ctx) => ({
  adjustment: await w.state(id),
  instance: await w.instance(id),
  version: await w.businessVersion(id),
  org: await w.rows(id),
  transfers: await w.transferRows(id),
  generated: await storedRows(w, id),
  audits: await w.inTenant(async (tx) =>
    resultRows<{ action: string }>(
      await tx.execute(sql`
    SELECT action FROM audit_events WHERE action LIKE 'org-adjustment.transfer-item.%'
    AND (before ->> 'adjustmentId' = ${id} OR after ->> 'adjustmentId' = ${id}) ORDER BY occurred_at, id
  `),
    ).map((row) => row.action),
  ),
});

describe('AC-OA-02 / 05 / 14 F-604 审批中编辑负责人联动', () => {
  it('编辑并同意时开启新负责人经理调整并显式指定经理，按原流程推进到下一节点', async () => {
    const { w, view, headChange, newHead, top } = await base('f604-approve-edit', [ADJUST, MANAGER], 'with_approve');
    const manager = await w.staff(top);
    const itemId = (await w.item(view.id, headChange({ adjustNewHeadManager: false }))).items[0]!.id;
    const submit = await w.submitted(view.id);
    const instance = await w.instance(view.id);

    await ok(
      await w.act(view.id, w.hrbp, 'approve', {
        fields: { [ADJUST]: patch(itemId, true), [MANAGER]: patch(itemId, manager) },
      }),
    );
    expect(await storedRows(w, view.id)).toMatchObject([
      { generated_reason: 'old_head_subordinate' },
      { generated_reason: 'old_head_subordinate' },
      { generated_reason: 'new_head_manager', employee_id: newHead, direct_manager_id: manager },
    ]);
    expect(await w.businessVersion(view.id)).toBe(`revision:${submit.revision + 1}`);
    expect(await w.instance(view.id)).toMatchObject({ id: instance.id, status: 'running', currentNodeKey: 'n2' });
    await w.acted(view.id, w.head, 'approve');
  });

  it('同一批暂存来源交换新负责人时按最终整单生成，无中间态同员工撞车', async () => {
    const { w, view, boss, top, newHead, sub1 } = await base('f604-swap', [HEAD]);
    await w.item(view.id, rename(w.b));
    const staged = (personInChargeId: string) =>
      newOrg(top, {
        isStaged: true,
        personInChargeId,
        adjustNewHeadManager: true,
        newHeadManagerId: boss,
      });
    const first = (await w.item(view.id, staged(newHead))).items[0]!.id;
    const second = (await w.item(view.id, staged(sub1))).items[0]!.id;
    await w.submitted(view.id);

    await ok(
      await w.act(view.id, w.hrbp, 'edit', {
        fields: { [HEAD]: [...patch(first, sub1), ...patch(second, newHead)] },
      }),
    );
    expect(await storedRows(w, view.id)).toMatchObject([
      { generated_by_item_id: first, employee_id: sub1 },
      { generated_by_item_id: second, employee_id: newHead },
    ]);
  });

  it('候选新负责人不在本组织时共用 OA-R7 整单校验，组织行、生成行和审批状态均回滚', async () => {
    const c = await submitted('f604-a12');
    const outsider = await c.w.staff(c.top);
    const before = await state(c);

    await expectError(
      await edit(c, { [HEAD]: patch(c.itemId, outsider) }),
      400,
      'VALIDATION_FAILED',
      'ORG_ADJUSTMENT_HEAD_NOT_IN_ORG',
    );
    expect(await state(c)).toEqual(before);
  });

  it('手写调动基线过期时仍拒绝编辑，生成行和审批状态一起回滚', async () => {
    const c = await base('f604-stale', [TRANSFER]);
    const { w, view, headChange, boss } = c;
    const id = view.id;
    const itemId = (await w.item(id, headChange())).items[0]!.id;
    const employee = await w.staff(w.a);
    const transfer = await w.transfer(id, w.transferBody(employee, { orgId: w.b }));
    await w.submitted(id);
    const record = (await w.transferRows(id)).find((row) => row.id === transfer.items[0]!.id)!;
    const external = await w.call('POST', `/api/tenant/employment/employees/${employee}/businesses`, {
      ifMatch: record.base_employee_revision,
      body: { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-01', fields: { directManagerId: boss } },
    });
    expect(external.status, await external.clone().text()).toBe(201);
    const before = await state({ ...c, id, itemId });

    await expectError(
      await edit({ ...c, id, itemId }, { [TRANSFER]: patch(itemId, false) }),
      409,
      'CONFLICT',
      'ORG_ADJUSTMENT_BASELINE_CHANGED',
    );
    expect(await state({ ...c, id, itemId })).toEqual(before);
  });

  it('开启转交与已有手写调动冲突，保留原调动和审批状态', async () => {
    const { w, view, headChange, sub1 } = await base('f604-duplicate', [TRANSFER]);
    const itemId = (await w.item(view.id, headChange({ transferOldHeadSubordinates: false }))).items[0]!.id;
    await w.transfer(view.id, w.transferBody(sub1, { orgId: w.b }));
    await w.submitted(view.id);
    const before = await w.transferRows(view.id);

    const res = await w.act(view.id, w.hrbp, 'edit', { fields: { [TRANSFER]: patch(itemId, true) } });

    await expectError(res, 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_DUPLICATE');
    expect(await w.transferRows(view.id)).toEqual(before);
  });

  it('未开放节点字段时拒绝；已开放但撤去生成行字段写权时也拒绝', async () => {
    const c = await submitted('f604-fields', [TRANSFER]);
    const before = await state(c);
    await expectError(await edit(c, { [MANAGER]: patch(c.itemId, c.oldHead) }), 403, 'FORBIDDEN');
    expect(await state(c)).toEqual(before);

    c.w.access.deniedFields.add('transferItems.directManagerId');
    await expectError(await edit(c, { [TRANSFER]: patch(c.itemId, false) }), 403, 'FORBIDDEN');
    expect(await state(c)).toEqual(before);
  });

  it('新候选或旧生成行员工超出审批人任职范围时拒绝，且信封不带员工标识', async () => {
    const c = await submitted('f604-scope');
    const external = await c.w.staff(c.unit);
    const before = await state(c);
    c.w.access.employment = onlyPeople(c.unit, c.sub1, c.sub2, c.newHead);
    const create = await edit(c, { [HEAD]: patch(c.itemId, external) });
    await expectError(create, 404, 'NOT_FOUND');
    expect(await create.clone().text()).not.toContain(external);

    c.w.access.employment = onlyPeople(c.unit, c.newHead);
    const remove = await edit(c, { [TRANSFER]: patch(c.itemId, false) });
    await expectError(remove, 404, 'NOT_FOUND');
    expect(await remove.clone().text()).not.toContain(c.sub1);
    expect(await remove.clone().text()).not.toContain(c.sub2);
    c.w.access.employment = onlyPeople(c.unit, c.sub1, c.sub2, c.newHead);
    expect((await state(c)).transfers).toEqual(before.transfers);
    expect(await c.w.state(c.id)).toEqual(before.adjustment);
  });

  it('重放成功回执不重复写；撤去已删生成行的任职范围后按首次删除侧拒绝', async () => {
    const c = await submitted('f604-replay');
    const instance = await c.w.instance(c.id);
    const task = instance.tasks.find((task) => task.assigneeUserId === c.w.hrbp.userId)!;
    const path = `/api/tenant/approval/tasks/${task.id}/edit`;
    const request = {
      ifMatch: instance.revision,
      idempotencyKey: randomUUID(),
      body: { fields: { [TRANSFER]: patch(c.itemId, false) } },
    };
    const send = () => c.w.call('POST', path, request, c.w.hrbp.userId);

    const before = await state(c);
    const first = await send();
    await ok(first);
    expect(await first.json()).not.toHaveProperty('editRecords');
    const after = await state(c);
    expect(after.audits).toHaveLength(before.audits.length + 4);
    await ok(await send());
    expect(await state(c)).toEqual(after);
    c.w.access.employment = onlyPeople(c.unit, c.newHead);
    await expectError(await send(), 404, 'NOT_FOUND');
    expect(await c.w.transferRows(c.id)).toEqual(after.transfers);
  });

  it('超过 500 行时拒绝整次生成，信封不回显总数', { timeout: 240_000 }, async () => {
    const { w, view, headChange, sub1 } = await base('f604-limit', [TRANSFER]);
    const itemId = (await w.item(view.id, headChange({ transferOldHeadSubordinates: false }))).items[0]!.id;
    await w.submitted(view.id);
    await cloneStaff(testDb().db, w.tenant.id, sub1, 498);
    const before = await w.transferRows(view.id);
    const res = await w.act(view.id, w.hrbp, 'edit', { fields: { [TRANSFER]: patch(itemId, true) } });

    await expectError(res, 413, 'PAYLOAD_TOO_LARGE', 'ORG_ADJUSTMENT_LIMIT_EXCEEDED');
    expect((await bodyOf(res)).error?.details).not.toHaveProperty('count');
    expect(await w.transferRows(view.id)).toEqual(before);
  });
});
