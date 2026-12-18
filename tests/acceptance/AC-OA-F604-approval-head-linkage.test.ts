import { randomUUID } from 'node:crypto';
import { bootstrapTenantAdmin } from '@italent/api';
import { getTenant, sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { setup, storedRows } from './AC-OA-02-05-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { bodyOf, expectError, MAIN, ORG } from './AC-OA-head-support.js';
import { cloneStaff } from './AC-OA-exec-support.js';
import { newOrg, rename } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import {
  addMember,
  createProfile,
  grant,
  makeGrantable,
  type MyObjectPermission,
  type PermissionWorld,
  setObjectPermission,
} from './AC-PRM-support.js';
import { HR } from './support/f061.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();
const ADJUST = 'orgItems.adjustNewHeadManager';
const MANAGER = 'orgItems.newHeadManagerId';
const TRANSFER = 'orgItems.transferOldHeadSubordinates';
const HEAD = 'orgItems.personInChargeId';
const EMPLOYMENT = 'TenantBase.EmploymentRecord';
const ok = async (res: Response) => expect(res.status, await res.clone().text()).toBe(200);
const base = (label: string, editableFields: string[], editMode: 'separate' | 'with_approve' = 'separate') =>
  setup(testDb().db, label, { nodes: oaNodes([{ editableFields, editMode }]) });

async function submitted(
  label: string,
  editable = [ADJUST, MANAGER, TRANSFER, HEAD],
  linkage: Record<string, unknown> = {},
) {
  const c = await base(label, editable);
  const id = c.view.id;
  const itemId = (await c.w.item(id, c.headChange(linkage))).items[0]!.id;
  await c.w.submitted(id);
  return { ...c, id, itemId };
}

type Ctx = Awaited<ReturnType<typeof submitted>>;
const patch = (itemId: string, value: unknown) => [{ itemId, value }];
const edit = (c: Ctx, fields: Record<string, unknown>) => c.w.act(c.id, c.w.hrbp, 'edit', { fields });
const state = async ({ w, id }: Pick<Ctx, 'w' | 'id'>) => ({
  adjustment: await w.state(id),
  instance: await w.instance(id),
  version: await w.businessVersion(id),
  org: await w.inTenant(async (tx) =>
    resultRows(await tx.execute(sql`SELECT * FROM org_adjustment_org_items WHERE adjustment_id = ${id} ORDER BY seq`)),
  ),
  orgAudits: await w.inTenant(async (tx) =>
    resultRows(
      await tx.execute(sql`
      SELECT id, action, before, after FROM audit_events
      WHERE action LIKE 'org-adjustment.item.%'
        AND coalesce(after->>'adjustmentId', before->>'adjustmentId') = ${id}
      ORDER BY id
    `),
    ),
  ),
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

/** 只用替身搭建已提交单据，审批写入与权限配置均走真实 createApp 授权器。 */
async function realApprover({ w, id }: Pick<Ctx, 'w' | 'id'>) {
  const { db } = w;
  const tenant = (await getTenant(db, w.tenant.id))!;
  const api = tenantApi(db, { authorize: undefined, clock: w.clock });
  const admin = await addMember({ db, tenant } as PermissionWorld, 'f604-admin');
  const adminRecord = await bootstrapTenantAdmin(db, { tenantId: tenant.id, userId: admin.id }, cmd());
  const world = { db, tenant, admin, adminRecord, api, asAdmin: { user: admin.id, tenant: tenant.id } };
  const profile = await createProfile(world, 'f604-reviewer');
  const actor = { user: w.hrbp.userId, tenant: tenant.id };
  const save = async (objectCode: string, readOnlyField?: string) => {
    const { dataOperations, fields, buttons } = HR.objects.find((entry) => entry.objectCode === objectCode)!;
    await ok(
      await setObjectPermission(
        world,
        profile,
        {
          dataOperations,
          fields: fields.map((field) => (field.fieldCode === readOnlyField ? { ...field, edit: false } : field)),
          buttons: [...buttons],
        },
        objectCode,
      ),
    );
    if (!readOnlyField) return;
    const effective = await api.request('GET', `/api/tenant/permission/me/objects/${objectCode}`, actor);
    await ok(effective);
    const permissions = (await effective.json()) as MyObjectPermission;
    expect(permissions.dataOperations).toMatchObject(dataOperations);
    expect(permissions.viewableFields).toContain(readOnlyField);
    expect(permissions.editableFields).not.toContain(readOnlyField);
  };
  for (const objectCode of [MAIN, ORG, EMPLOYMENT]) await save(objectCode);
  await makeGrantable(world, [profile.id]);
  const granted = await grant(world, actor.user, profile.id);
  expect(granted.status, await granted.clone().text()).toBe(201);

  let scopeRevision = 0;
  const scope = async (includeBranchB: boolean) => {
    await ok(
      await api.request('PUT', `/api/tenant/permission/scopes/${actor.user}/TenantBase`, {
        ...world.asAdmin,
        ifMatch: scopeRevision,
        body: {
          kind: 'org_range',
          orgRanges: [
            { orgId: w.subject, includeDescendants: true },
            { orgId: w.a, includeDescendants: true },
            { orgId: w.b, includeDescendants: includeBranchB },
          ],
        },
      }),
    );
    scopeRevision += 1;
  };
  await scope(true);

  const request = async (fields: Record<string, unknown>) => {
    const instance = await w.instance(id);
    const task = instance.tasks.find((entry) => entry.assigneeUserId === actor.user && entry.status === 'pending')!;
    const options = { ...actor, idempotencyKey: randomUUID(), ifMatch: instance.revision, body: { fields } };
    return () => api.request('POST', `/api/tenant/approval/tasks/${task.id}/edit`, options);
  };
  return { save, scope, request };
}

async function denied(res: Response, status: 403 | 404, ...employeeIds: string[]) {
  expect(res.status, res.ok ? '无权审批编辑请求被放行' : await res.clone().text()).toBe(status);
  await expectError(res, status, status === 403 ? 'FORBIDDEN' : 'NOT_FOUND');
  const text = await res.clone().text();
  for (const id of employeeIds) expect(text).not.toContain(id);
  expect((await bodyOf(res)).error?.details ?? {}).not.toHaveProperty('count');
}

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
    const before = await state({ w, id });

    await expectError(
      await edit({ ...c, id, itemId }, { [TRANSFER]: patch(itemId, false) }),
      409,
      'CONFLICT',
      'ORG_ADJUSTMENT_BASELINE_CHANGED',
    );
    expect(await state({ w, id })).toEqual(before);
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

  it('真实授权：节点未开放字段或撤去申请单生成行字段写权时拒绝', async () => {
    const c = await submitted('f604-fields', [TRANSFER]);
    const approver = await realApprover(c);
    const before = await state(c);
    const badField = await approver.request({ [MANAGER]: patch(c.itemId, c.oldHead) });
    await denied(await badField(), 403);
    expect(await state(c)).toEqual(before);

    await approver.save(MAIN, 'transferItems.directManagerId');
    const disable = await approver.request({ [TRANSFER]: patch(c.itemId, false) });
    await denied(await disable(), 403, c.sub1, c.sub2, c.newHead);
    expect(await state(c)).toEqual(before);

    await approver.save(MAIN);
    const first = await disable();
    await ok(first);
    expect(await first.json()).not.toHaveProperty('editRecords');
    const after = await state(c);
    expect(after.audits).toHaveLength(before.audits.length + 4);
    await ok(await disable());
    expect(await state(c)).toEqual(after);
  });

  it.each(['首次', '重放'] as const)('P1 组织负责人仅有查看权时，%s更换负责人拒绝且整笔不写', async (when) => {
    const c = await submitted('f604-org-field');
    const approver = await realApprover(c);
    const send = await approver.request({ [HEAD]: patch(c.itemId, c.sub1) });
    if (when === '重放') {
      const first = await send();
      await ok(first);
      expect(await first.json()).not.toHaveProperty('editRecords');
      expect((await storedRows(c.w, c.id)).find((row) => row.generated_reason === 'new_head_manager')).toMatchObject({
        employee_id: c.sub1,
      });
      const after = await state(c);
      await ok(await send());
      expect(await state(c)).toEqual(after);
    }

    await approver.save(ORG, 'personInChargeId');
    const before = await state(c);
    await denied(await send(), 403, c.sub1, c.newHead);
    expect(await state(c)).toEqual(before);
  });

  it.each(['首次', '重放'] as const)('P1 任职直线经理仅有查看权时，%s仅删除生成行拒绝且整笔不写', async (when) => {
    const c = await submitted('f604-manager-field', [ADJUST], { transferOldHeadSubordinates: false });
    const approver = await realApprover(c);
    const send = await approver.request({ [ADJUST]: patch(c.itemId, false) });
    expect(await storedRows(c.w, c.id)).toMatchObject([{ generated_reason: 'new_head_manager' }]);
    if (when === '重放') {
      const first = await send();
      await ok(first);
      expect(await first.json()).not.toHaveProperty('editRecords');
      expect(await storedRows(c.w, c.id)).toEqual([]);
      const after = await state(c);
      await ok(await send());
      expect(await state(c)).toEqual(after);
    }

    await approver.save(EMPLOYMENT, 'directManagerId');
    const before = await state(c);
    await denied(await send(), 403, c.newHead);
    expect(await state(c)).toEqual(before);
  });

  it('真实范围：生成行的新建、删除和各自重放都复核范围，失败整笔不写', async () => {
    const c = await base('f604-scope', [TRANSFER]);
    const { w, view, headChange, oldHead } = c;
    const outsideOrg = await c.orgUnder(w.b, oldHead);
    const employee = await w.employee('合成范围外下属');
    await w.hire(employee.id, { departmentId: outsideOrg, directManagerId: oldHead });
    const id = view.id;
    const itemId = (await w.item(id, headChange({ transferOldHeadSubordinates: false }))).items[0]!.id;
    await w.submitted(id);
    const current = { ...c, id, itemId };
    const approver = await realApprover(current);
    const enable = await approver.request({ [TRANSFER]: patch(itemId, true) });

    await approver.scope(false);
    const beforeCreate = await state(current);
    await denied(await enable(), 404, employee.id);
    expect(await state(current)).toEqual(beforeCreate);

    await approver.scope(true);
    await ok(await enable());
    expect(await storedRows(w, id)).toContainEqual(expect.objectContaining({ employee_id: employee.id }));
    const disable = await approver.request({ [TRANSFER]: patch(itemId, false) });

    await approver.scope(false);
    const beforeDelete = await state(current);
    await denied(await enable(), 404, employee.id);
    await denied(await disable(), 404, employee.id);
    expect(await state(current)).toEqual(beforeDelete);

    await approver.scope(true);
    await ok(await disable());
    const deleted = await state(current);
    expect(deleted.generated).toMatchObject([{ generated_reason: 'new_head_manager' }]);
    await ok(await disable());
    expect(await state(current)).toEqual(deleted);
    await approver.scope(false);
    await denied(await disable(), 404, employee.id);
    expect(await state(current)).toEqual(deleted);
  });

  it('501 行混有范围外下属：先返回 404，信封和单据均不披露候选', async () => {
    const c = await base('f604-mixed-limit', [TRANSFER]);
    const { w, view, headChange, oldHead, sub1 } = c;
    const outsideOrg = await c.orgUnder(w.b, oldHead);
    const outside = await w.employee('合成越界候选');
    await w.hire(outside.id, { departmentId: outsideOrg, directManagerId: oldHead });
    const id = view.id;
    const itemId = (await w.item(id, headChange({ transferOldHeadSubordinates: false }))).items[0]!.id;
    await w.submitted(id);
    await cloneStaff(testDb().db, w.tenant.id, sub1, 497);
    const approver = await realApprover({ w, id });
    await approver.scope(false);
    const before = await state({ w, id });
    const send = await approver.request({ [TRANSFER]: patch(itemId, true) });

    const response = await send();
    await denied(response, 404, outside.id, sub1, c.sub2, c.newHead);
    const text = await response.clone().text();
    expect(text).not.toContain(outsideOrg);
    expect(text).not.toContain('501');
    expect(await state({ w, id })).toEqual(before);
  });

  it('超过 500 行时拒绝整次生成，信封不回显总数', { timeout: 120_000 }, async () => {
    let started = performance.now();
    const mark = (phase: string) => {
      const now = performance.now();
      console.info(`F-604 timing ${phase} ${((now - started) / 1000).toFixed(3)}s`);
      started = now;
    };
    const { w, view, headChange, sub1 } = await base('f604-limit', [TRANSFER]);
    const itemId = (await w.item(view.id, headChange({ transferOldHeadSubordinates: false }))).items[0]!.id;
    await w.submitted(view.id);
    mark('base');
    await cloneStaff(testDb().db, w.tenant.id, sub1, 498);
    mark('cloneStaff 498');
    const current = { w, id: view.id };
    const approver = await realApprover(current);
    mark('realApprover');
    const before = await state(current);
    const send = await approver.request({ [TRANSFER]: patch(itemId, true) });
    mark('request preparation');
    const res = await send();
    mark('approval request');

    await expectError(res, 413, 'PAYLOAD_TOO_LARGE', 'ORG_ADJUSTMENT_LIMIT_EXCEEDED');
    expect((await bodyOf(res)).error?.details).not.toHaveProperty('count');
    expect(await state(current)).toEqual(before);
    mark('assertions');
  });
});
