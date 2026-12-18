/**
 * BE-11c2-a 第 3 轮（DEC-1040 P2-06、DEC-1030 P2-12 选 A）及 F-604：
 * 整单刷新不给过期的生成行换新基线，提交继续被拒并提示从来源行重新生成；审批中编辑负责人联动字段重算生成行；
 * 新负责人没有默认经理（或经理就是自己）一律 400，开关关闭时给 newHeadManagerId 同样 400。
 * 红测都落在业务断言上（状态码 / 落库 / 基线值），不依赖未实现的函数名。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { setup, storedRows } from './AC-OA-02-05-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { bodyOf, expectError } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const setupR3 = (label: string) => setup(testDb().db, label);
type Ctx = Awaited<ReturnType<typeof setupR3>>;

const BASELINE_CHANGED = 'ORG_ADJUSTMENT_BASELINE_CHANGED';
const MANAGER_MISSING = 'ORG_ADJUSTMENT_NEW_HEAD_MANAGER_MISSING';

/** 外部走任职业务接口改员工（生效日早于调整单生效日），使调动行建行时的基线过期。 */
async function externalChange(c: Ctx, employeeId: string, fields: Record<string, unknown>) {
  const [row] = await c.w.inTenant(async (tx) =>
    resultRows<{ revision: number }>(
      await tx.execute(sql`SELECT revision FROM employment_employees
        WHERE tenant_id = ${c.w.tenant.id} AND id = ${employeeId}::uuid`),
    ),
  );
  const res = await c.w.call('POST', `/api/tenant/employment/employees/${employeeId}/businesses`, {
    ifMatch: row!.revision,
    body: { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-01', fields },
  });
  expect(res.status, await res.clone().text()).toBe(201);
}

interface Baseline {
  employee_id: string;
  generated_reason: string | null;
  base_record_id: string;
  base_employee_revision: number;
}

/** 调动行落库的基线（现行任职记录、员工 revision），按行序。 */
const baselines = (c: Ctx) =>
  c.w.inTenant(async (tx) =>
    resultRows<Baseline>(
      await tx.execute(sql`SELECT employee_id, generated_reason, base_record_id, base_employee_revision
        FROM org_adjustment_transfer_items WHERE adjustment_id = ${c.view.id} ORDER BY seq`),
    ),
  );

/** 关掉再打开某个联动开关：从来源组织行重新生成（DEC-1040）。 */
async function regenerate(c: Ctx, itemId: string) {
  for (const value of [false, true]) {
    const res = await c.w.patchItem(c.view.id, itemId, { transferOldHeadSubordinates: value });
    expect(res.status, await res.clone().text()).toBe(200);
  }
}

describe('P2-06 整单刷新不给过期的生成行换新基线（DEC-1040）', () => {
  async function staleGenerated(label: string, fields: (c: Ctx) => Record<string, unknown>) {
    const c = await setupR3(label);
    const created = await c.w.item(c.view.id, c.headChange());
    await externalChange(c, c.sub1, fields(c));
    return { c, itemId: created.items[0]!.id, stale: await baselines(c) };
  }

  const leftLine = (c: Ctx) => ({ directManagerId: c.boss });
  const departmentChanged = (c: Ctx) => ({ departmentId: c.w.b });

  it.each([
    ['员工已离开原汇报线', 'r3-left-line', leftLine],
    ['员工部门已变', 'r3-dept-changed', departmentChanged],
  ])('%s：整单刷新后基线不动、提交仍 409 并提示重新生成；从来源行重新生成后可提交', async (_name, label, fields) => {
    const { c, itemId, stale } = await staleGenerated(label, fields);
    const { w, view } = c;
    const conflict = await w.submit(view.id);
    await expectError(conflict, 409, 'CONFLICT', BASELINE_CHANGED);

    const refreshed = await w.rebaseAll(view.id);
    expect(refreshed.status, await refreshed.clone().text()).toBe(200);
    expect(await baselines(c)).toEqual(stale); // 过期的生成行没有拿到新基线
    const again = await w.submit(view.id);
    await expectError(again, 409, 'CONFLICT', BASELINE_CHANGED);
    expect((await bodyOf(again)).error?.message).toContain('重新生成');

    await regenerate(c, itemId);
    const rows = await storedRows(w, view.id);
    expect(
      rows.filter((row) => row.generated_reason === 'old_head_subordinate').map((row) => row.employee_id),
    ).not.toContain(fields === leftLine ? c.sub1 : '');
    await w.submitted(view.id);
  });

  it('部门已变的员工重新生成后，生成行取的是员工现在的部门，库里没有按旧部门生成的行', async () => {
    const { c, itemId } = await staleGenerated('r3-dept-regenerated', departmentChanged);
    await c.w.rebaseAll(c.view.id);

    await regenerate(c, itemId);

    const mine = (await storedRows(c.w, c.view.id)).filter((row) => row.employee_id === c.sub1);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ generated_reason: 'old_head_subordinate', department_id: c.w.b });
    await c.w.submitted(c.view.id);
  });

  it('手写行与生成行都过期：整单刷新只刷手写行，提交只列生成行', async () => {
    const c = await setupR3('r3-mixed');
    const created = await c.w.item(c.view.id, c.headChange({ adjustNewHeadManager: false }));
    const mine = await c.w.staff(c.w.a);
    const row = await c.w.seed(c.view.id, mine);
    await externalChange(c, c.sub1, { directManagerId: c.boss });
    await externalChange(c, mine, { directManagerId: c.boss });
    const stale = await baselines(c);

    expect((await c.w.rebaseAll(c.view.id)).status).toBe(200);

    const after = await baselines(c);
    for (const [index, before] of stale.entries()) {
      const handwritten = before.employee_id === mine;
      expect(after[index]!.base_employee_revision === before.base_employee_revision, before.employee_id).toBe(
        !handwritten,
      );
    }
    const conflict = await c.w.submit(c.view.id);
    await expectError(conflict, 409, 'CONFLICT', BASELINE_CHANGED);
    const listed = (await bodyOf(conflict)).error?.details?.items as { itemId: string }[];
    expect(listed.map((entry) => entry.itemId)).not.toContain(row);
    expect(created.items).toHaveLength(1);
  });
});

describe('F-604 审批中编辑负责人联动字段', () => {
  it('关闭原下属转交：移除原下属生成行，保留新负责人经理行及审批待办', async () => {
    const editable = ['orgItems.personInChargeId', 'orgItems.transferOldHeadSubordinates', 'orgItems.name'];
    const c = await setup(testDb().db, 'r3-approval-edit', { nodes: oaNodes([{ editableFields: editable }]) });
    const { w, view, headChange } = c;
    const created = await w.item(view.id, headChange());
    const itemId = created.items[0]!.id;
    await w.submitted(view.id);
    const state = await w.state(view.id);
    const instance = await w.instance(view.id);

    const res = await w.act(view.id, w.hrbp, 'edit', {
      fields: { 'orgItems.transferOldHeadSubordinates': [{ itemId, value: false }] },
    });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(await storedRows(w, view.id)).toMatchObject([
      { employee_id: c.newHead, generated_reason: 'new_head_manager', direct_manager_id: c.boss },
    ]);
    expect(await w.state(view.id)).toEqual({ ...state, revision: state.revision + 1 });
    expect(await w.businessVersion(view.id)).toBe(`revision:${state.revision + 1}`);
    expect(await w.instance(view.id)).toMatchObject({
      id: instance.id,
      status: 'running',
      currentNodeKey: instance.currentNodeKey,
      tasks: instance.tasks,
    });
    await w.acted(view.id, w.hrbp, 'approve');
    await w.acted(view.id, w.head, 'approve');
    expect((await w.instance(view.id)).status).toBe('approved');
  });

  it('更换新负责人：旧来源生成集合被替换，新负责人从原下属集合排除', async () => {
    const editable = ['orgItems.personInChargeId'];
    const c = await setup(testDb().db, 'r3-approval-edit-head', { nodes: oaNodes([{ editableFields: editable }]) });
    const { w, view, headChange, sub1 } = c;
    const created = await w.item(view.id, headChange());
    const itemId = created.items[0]!.id;
    await w.submitted(view.id);

    const changed = await w.act(view.id, w.hrbp, 'edit', {
      fields: { 'orgItems.personInChargeId': [{ itemId, value: sub1 }] },
    });
    expect(changed.status, await changed.clone().text()).toBe(200);
    const generated = (await storedRows(w, view.id)).map((row) => ({
      employee: row.employee_id,
      reason: row.generated_reason,
      manager: row.direct_manager_id,
      source: row.generated_by_item_id,
    }));
    expect(generated).toEqual([
      { employee: c.sub2, reason: 'old_head_subordinate', manager: sub1, source: itemId },
      { employee: sub1, reason: 'new_head_manager', manager: c.boss, source: itemId },
    ]);
  });
});

describe('P2-12 新负责人的直线经理：取不到或就是自己 → 400（DEC-1030 A）', () => {
  /** 上级组织没有负责人的 unit（默认经理取不到）。 */
  async function noSuperiorHead(c: Ctx) {
    const res = await c.w.call('POST', '/api/tenant/org/organizations', {
      ifMatch: 0,
      body: {
        name: `ZZ_无负责人上级${uniqueSuffix()}`,
        establishedOn: '2020-01-01',
        parents: { admin: { parentId: c.w.a } },
      },
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const lone = await c.orgUnder(((await res.json()) as { id: string }).id, c.oldHead);
    return { lone, loneHead: await c.w.staff(lone) };
  }

  const nothingWritten = async (c: Ctx) => {
    expect(await c.w.rows(c.view.id)).toEqual([]);
    expect(await storedRows(c.w, c.view.id)).toEqual([]);
  };

  it('上级组织没有负责人、也没填 newHeadManagerId：POST 400，组织行与生成行都不落库', async () => {
    const c = await setupR3('r3-missing-post');
    const { lone, loneHead } = await noSuperiorHead(c);

    const res = await c.w.addItem(c.view.id, c.headChange({ targetOrgId: lone, personInChargeId: loneHead }));

    await expectError(res, 400, 'VALIDATION_FAILED', MANAGER_MISSING);
    expect((await bodyOf(res)).error?.details?.fields).toHaveProperty('newHeadManagerId'); // 前端按字段标红
    await nothingWritten(c);
  });

  it('显式 newHeadManagerId 就是新负责人自己：400，不落库', async () => {
    const c = await setupR3('r3-self-post');

    const res = await c.w.addItem(c.view.id, c.headChange({ newHeadManagerId: c.newHead }));

    await expectError(res, 400, 'VALIDATION_FAILED', MANAGER_MISSING);
    await nothingWritten(c);
  });

  it('PATCH 打开“调整新负责人直线经理”但取不到经理：400，开关与生成行都不变', async () => {
    const c = await setupR3('r3-missing-patch');
    const { lone, loneHead } = await noSuperiorHead(c);
    const created = await c.w.item(
      c.view.id,
      c.headChange({ targetOrgId: lone, personInChargeId: loneHead, adjustNewHeadManager: false }),
    );
    const rowsBefore = await storedRows(c.w, c.view.id);

    const res = await c.w.patchItem(c.view.id, created.items[0]!.id, { adjustNewHeadManager: true });

    await expectError(res, 400, 'VALIDATION_FAILED', MANAGER_MISSING);
    expect(await storedRows(c.w, c.view.id)).toEqual(rowsBefore);
    const [stored] = await c.w.inTenant(async (tx) =>
      resultRows<{ flag: boolean }>(
        await tx.execute(sql`SELECT adjust_new_head_manager AS flag FROM org_adjustment_org_items
          WHERE adjustment_id = ${c.view.id}`),
      ),
    );
    expect(stored?.flag).toBe(false);
  });

  it('上级组织改成同一个人当负责人 → 下级新负责人的默认经理就是自己：400，上级行不落库', async () => {
    const c = await setupR3('r3-superior-same');
    await c.w.item(c.view.id, c.headChange({ transferOldHeadSubordinates: false }));
    const before = await storedRows(c.w, c.view.id);

    const res = await c.w.addItem(c.view.id, {
      entry: 'detail.change',
      adjustType: 2,
      targetOrgId: c.top,
      personInChargeId: c.newHead,
      transferOldHeadSubordinates: false,
      adjustNewHeadManager: false,
    });

    await expectError(res, 400, 'VALIDATION_FAILED', MANAGER_MISSING);
    expect(await storedRows(c.w, c.view.id)).toEqual(before);
    expect(await c.w.rows(c.view.id)).toHaveLength(1);
  });

  it('开关关闭却给了 newHeadManagerId：400，字段是 newHeadManagerId', async () => {
    const c = await setupR3('r3-flag-off');

    const res = await c.w.addItem(c.view.id, c.headChange({ adjustNewHeadManager: false, newHeadManagerId: c.boss }));

    await expectError(res, 400, 'VALIDATION_FAILED');
    expect(JSON.stringify((await bodyOf(res)).error?.details)).toContain('newHeadManagerId');
    await nothingWritten(c);
  });

  it('正例：显式经理 / 上级组织负责人作默认经理都 201，生成新负责人那一行', async () => {
    const explicit = await setupR3('r3-ok-explicit');
    const manager = await explicit.w.staff(explicit.w.a);
    const first = await explicit.w.addItem(explicit.view.id, explicit.headChange({ newHeadManagerId: manager }));
    expect(first.status, await first.clone().text()).toBe(201);
    const picked = (await storedRows(explicit.w, explicit.view.id)).find(
      (r) => r.generated_reason === 'new_head_manager',
    );
    expect(picked?.direct_manager_id).toBe(manager);

    const byDefault = await setupR3('r3-ok-default');
    const second = await byDefault.w.addItem(byDefault.view.id, byDefault.headChange());
    expect(second.status, await second.clone().text()).toBe(201);
    const defaulted = (await storedRows(byDefault.w, byDefault.view.id)).find(
      (r) => r.generated_reason === 'new_head_manager',
    );
    expect(defaulted?.direct_manager_id).toBe(byDefault.boss);
  });
});
