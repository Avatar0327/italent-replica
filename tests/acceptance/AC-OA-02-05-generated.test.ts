/**
 * BE-11c2-a（R2-T08 §8.2，DEC-1024）：换负责人时按两个联动选项生成调动行。
 *  - AC-OA-02：原负责人直属下级 → 新负责人；新负责人 → 上级组织负责人（OA-R4）或 `newHeadManagerId`；
 *    生成行类型取预置 in_department、表单取该类型默认表单、原因为空；部门等取生效日现值，虚线经理不动；
 *  - AC-OA-05（生成行部分）：生成行计入 500 行上限；与手写行同员工 → 整次写入 409；
 *  - 生成行按调动明细同一授权判定（写入 / 提交），任一行不过整次写入失败；
 *  - 改负责人 / 改选项重新生成，删组织行连带删除生成行；执行时各行独立成组，组织行失败则依赖失败。
 */
import { runEmploymentActivations } from '@italent/api';
import { sql } from '@italent/db';
import { TRANSFER_TYPES } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { findCurrentRecord } from '../../apps/api/src/modules/employment/read-model.js';
import { transferWorld, type TransferWorld } from './AC-OA-11cb-support.js';
import { expectError, only } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { uniqueSuffix } from './support/unique.js';
import { cmd } from './support/tenant-api.js';

const testDb = useTestDb();
const PRESET_FORM = TRANSFER_TYPES.find((type) => type.code === 'in_department')!.formId;
const GATE_REASON = 'ORG_ADJUSTMENT_HEAD_LINKAGE_NOT_AVAILABLE';

interface GeneratedRow {
  employee_id: string;
  seq: number;
  generated_by_item_id: string | null;
  generated_reason: string | null;
  direct_manager_id: string | null;
  dotted_manager_id: string | null;
  dotted_manager_specified: boolean;
  transfer_type_code: string;
  form_id: string;
  reason_code: string | null;
  department_id: string | null;
}

/** 读后端真实落库的行（含生成行专属列）；transferRows 夹具不含这些列。 */
async function storedRows(w: TransferWorld, id: string): Promise<GeneratedRow[]> {
  return w.inTenant(async (tx) =>
    resultRows<GeneratedRow>(
      await tx.execute(sql`SELECT employee_id, seq, generated_by_item_id, generated_reason, direct_manager_id,
          dotted_manager_id, dotted_manager_specified, transfer_type_code, form_id, reason_code, department_id
        FROM org_adjustment_transfer_items WHERE adjustment_id = ${id} ORDER BY seq`),
    ),
  );
}

/** 上级组织 top（负责人 boss）下的 unit（负责人 oldHead），两名直属下级与候选新负责人都在 unit。 */
async function setup(label: string) {
  const w = await transferWorld(testDb().db, label);
  const boss = await w.staff(w.a);
  const oldHead = await w.staff(w.a);
  const orgUnder = async (parentId: string, personInChargeId: string) => {
    const res = await w.call('POST', '/api/tenant/org/organizations', {
      ifMatch: 0,
      body: {
        name: `ZZ_负责人组织${uniqueSuffix()}`,
        establishedOn: '2020-01-01',
        parents: { admin: { parentId } },
        personInChargeId,
      },
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const top = await orgUnder(w.a, boss);
  const unit = await orgUnder(top, oldHead);
  const subordinate = async () => {
    const created = await w.employee(`ZZ_下属${uniqueSuffix()}`);
    await w.hire(created.id, { departmentId: unit, directManagerId: oldHead });
    return created.id;
  };
  const [sub1, sub2] = [await subordinate(), await subordinate()];
  const newHead = await w.staff(unit); // 新负责人本来就在本组织（HEAD_NOT_IN_ORG 不在本片范围）
  const view = await w.created(w.headBody({ adjustmentRange: [w.a, w.b] }));
  const headChange = (over: Record<string, unknown> = {}) => ({
    entry: 'detail.change',
    adjustType: 2,
    targetOrgId: unit,
    personInChargeId: newHead,
    transferOldHeadSubordinates: true,
    adjustNewHeadManager: true,
    ...over,
  });
  return { w, boss, oldHead, newHead, top, unit, sub1, sub2, view, headChange };
}

describe('AC-OA-02 换负责人生成调动行（§8.2，DEC-1024）', () => {
  it('两个选项都选：每名直属下级一行（→ 新负责人），新负责人一行（→ 上级组织负责人），字段取预置口径', async () => {
    const { w, boss, newHead, unit, sub1, sub2, view, headChange } = await setup('oa02-generate');

    const created = await w.item(view.id, headChange());

    const rows = await storedRows(w, view.id);
    const itemId = created.items[0]!.id;
    expect(rows.map((row) => row.employee_id).sort()).toEqual([newHead, sub1, sub2].sort());
    for (const row of rows) {
      expect(row).toMatchObject({
        generated_by_item_id: itemId,
        transfer_type_code: 'in_department',
        form_id: PRESET_FORM,
        reason_code: null,
        department_id: unit,
        dotted_manager_id: null,
        dotted_manager_specified: false,
      });
    }
    const byEmployee = new Map(rows.map((row) => [row.employee_id, row]));
    for (const sub of [sub1, sub2]) {
      expect(byEmployee.get(sub)).toMatchObject({
        generated_reason: 'old_head_subordinate',
        direct_manager_id: newHead,
      });
    }
    expect(byEmployee.get(newHead)).toMatchObject({ generated_reason: 'new_head_manager', direct_manager_id: boss });
  });

  it('只选原下属转交：只生成下属行；只选新负责人经理调整并给 newHeadManagerId：该行取给定经理', async () => {
    const { w, newHead, sub1, sub2, view, headChange } = await setup('oa02-single-option');
    const created = await w.item(view.id, headChange({ adjustNewHeadManager: false }));
    expect((await storedRows(w, view.id)).map((row) => row.employee_id).sort()).toEqual([sub1, sub2].sort());

    const manager = await w.staff(w.a);
    const res = await w.patchItem(view.id, created.items[0]!.id, {
      transferOldHeadSubordinates: false,
      adjustNewHeadManager: true,
      newHeadManagerId: manager,
    });

    expect(res.status, await res.clone().text()).toBe(200);
    const rows = await storedRows(w, view.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      employee_id: newHead,
      generated_reason: 'new_head_manager',
      direct_manager_id: manager,
    });
  });

  it('不再带 400 ORG_ADJUSTMENT_HEAD_LINKAGE_NOT_AVAILABLE 关口', async () => {
    const { w, view, headChange } = await setup('oa02-gate-removed');

    const res = await w.addItem(view.id, headChange());

    const text = await res.clone().text();
    expect(res.status, text).toBe(201);
    expect(text).not.toContain(GATE_REASON);
  });

  it('改新负责人后重新生成：旧生成行删除，下属改指新的负责人；两个选项关闭后生成行清空', async () => {
    const { w, newHead, unit, sub1, sub2, view, headChange } = await setup('oa02-regenerate');
    const created = await w.item(view.id, headChange());
    const itemId = created.items[0]!.id;
    const another = await w.staff(unit);

    const patched = await w.patchItem(view.id, itemId, { personInChargeId: another });

    expect(patched.status, await patched.clone().text()).toBe(200);
    const rows = await storedRows(w, view.id);
    expect(rows.map((row) => row.employee_id).sort()).toEqual([another, sub1, sub2].sort());
    expect(rows.find((row) => row.employee_id === newHead)).toBeUndefined();
    for (const sub of [sub1, sub2])
      expect(rows.find((row) => row.employee_id === sub)!.direct_manager_id).toBe(another);

    const cleared = await w.patchItem(view.id, itemId, {
      transferOldHeadSubordinates: false,
      adjustNewHeadManager: false,
    });
    expect(cleared.status, await cleared.clone().text()).toBe(200);
    expect(await storedRows(w, view.id)).toEqual([]);
  });

  it('删除组织行连带删除其生成行', async () => {
    const { w, view, headChange } = await setup('oa02-delete');
    const created = await w.item(view.id, headChange());
    expect(await storedRows(w, view.id)).toHaveLength(3);

    const res = await w.deleteItem(view.id, created.items[0]!.id);

    expect(res.status, await res.clone().text()).toBe(200);
    expect(await storedRows(w, view.id)).toEqual([]);
    expect(await w.rows(view.id)).toEqual([]);
  });
});

describe('AC-OA-02 / AC-OA-05 生成行的拒绝：整次写入失败，不留半套', () => {
  it('与同单手写行同一员工：409 ORG_ADJUSTMENT_ITEM_DUPLICATE，组织行与生成行都不写', async () => {
    const { w, sub1, view, headChange } = await setup('oa02-duplicate');
    await w.transfer(view.id, w.transferBody(sub1, { orgId: w.b }));

    const res = await w.addItem(view.id, headChange());

    await expectError(res, 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_DUPLICATE');
    expect(await w.rows(view.id)).toEqual([]);
    expect((await storedRows(w, view.id)).map((row) => row.employee_id)).toEqual([sub1]);
  });

  it('预置类型 in_department 已被租户停用：400，提示先启用，组织行与生成行都不写', async () => {
    const { w, view, headChange } = await setup('oa02-type-disabled');
    await w.inTenant(async (tx) => {
      await tx.execute(sql`INSERT INTO transfer_types(tenant_id,code,name,effective_date,enabled,display_order,form_id)
        VALUES(${w.tenant.id},'in_department','部门内调岗','2010-01-01',false,4,${PRESET_FORM})`);
    });

    const res = await w.addItem(view.id, headChange());

    await expectError(res, 400, 'VALIDATION_FAILED', 'ORG_ADJUSTMENT_HEAD_TRANSFER_TYPE_DISABLED');
    expect(await w.rows(view.id)).toEqual([]);
    expect(await storedRows(w, view.id)).toEqual([]);
  });

  it('AC-OA-05：生成行计入 500；499 行 + 生成 3 行 → 413，库里仍 499，组织行不写', async () => {
    const { w, view, headChange } = await setup('oa05-generated-limit');
    const filler = await w.staff(w.a);
    await w.seedMany(view.id, filler, 499);

    const res = await w.addItem(view.id, headChange());

    const body = (await res.json()) as { error?: { details?: Record<string, unknown> } };
    expect(res.status, JSON.stringify(body)).toBe(413);
    expect(body.error?.details).toMatchObject({
      reason: 'ORG_ADJUSTMENT_LIMIT_EXCEEDED',
      section: 'transfer',
      limit: 500,
      count: 502,
    });
    expect(await storedRows(w, view.id)).toHaveLength(499);
    expect(await w.rows(view.id)).toEqual([]);
  });

  it('AC-OA-05：498 行 + 生成 2 行 = 刚好 500，写入成功', async () => {
    const { w, view, headChange } = await setup('oa05-generated-exact');
    const filler = await w.staff(w.a);
    await w.seedMany(view.id, filler, 498);

    const res = await w.addItem(view.id, headChange({ adjustNewHeadManager: false }));

    expect(res.status, await res.clone().text()).toBe(201);
    expect(await storedRows(w, view.id)).toHaveLength(500);
  });

  it('生成行按调动明细授权：撤 directManagerId 写权后写入 403，整次不写；提交同样复核', async () => {
    const { w, view, headChange } = await setup('oa02-authority');
    w.access.deniedFields.add('transferItems.directManagerId');

    const denied = await w.addItem(view.id, headChange());

    await expectError(denied, 403, 'FORBIDDEN');
    expect(await w.rows(view.id)).toEqual([]);
    expect(await storedRows(w, view.id)).toEqual([]);

    w.access.deniedFields.clear();
    await w.item(view.id, headChange());
    const before = await w.state(view.id);
    w.access.deniedFields.add('transferItems.directManagerId');

    await expectError(await w.submit(view.id), 403, 'FORBIDDEN');
    expect(await w.state(view.id)).toEqual(before);
  });
});

describe('AC-OA-02 生成行的执行：各行独立成组，随组织行先落地', () => {
  async function approvedHeadChange(label: string) {
    const ctx = await setup(label);
    const { w, view, headChange } = ctx;
    await w.item(view.id, headChange());
    await w.submitted(view.id);
    await w.acted(view.id, w.hrbp, 'approve');
    await w.acted(view.id, w.head, 'approve');
    return ctx;
  }
  const managerOf = (w: TransferWorld, employeeId: string) =>
    w.inTenant(
      async (tx) =>
        (await findCurrentRecord(tx, w.tenant.id, employeeId, '2026-11-02'))?.fields.directManagerId ?? null,
    );

  it('执行后：下属的直线经理是新负责人，新负责人的直线经理是上级组织负责人，组织负责人已换', async () => {
    const { w, boss, newHead, unit, sub1, sub2, view } = await approvedHeadChange('oa02-execute');

    await w.run();
    await runEmploymentActivations(
      testDb().db,
      cmd(),
      { tenantId: w.tenant.id },
      { clock: () => new Date('2026-11-01T12:00:00Z') },
    );

    const results = (await w.transferRows(view.id)).map((row) => row.execution_result);
    expect(results).toEqual([1, 1, 1]);
    expect(await managerOf(w, sub1)).toBe(newHead);
    expect(await managerOf(w, sub2)).toBe(newHead);
    expect(await managerOf(w, newHead)).toBe(boss);
    const head = await w.inTenant(async (tx) =>
      resultRows<{ person_in_charge_id: string | null }>(
        await tx.execute(sql`SELECT person_in_charge_id FROM org_versions WHERE org_id = ${unit}
          ORDER BY version_no DESC LIMIT 1`),
      ),
    );
    expect(head[0]!.person_in_charge_id).toBe(newHead);
  });

  it('组织行执行失败：生成行 DEPENDENCY_FAILED，不改任何人的直线经理', async () => {
    const { w, oldHead, newHead, sub1, view } = await approvedHeadChange('oa02-dependency');
    w.access.org = only(w.b); // 单据所属组织不在申请人组织层范围内 → 负责人变更行失败

    await w.run();

    const [org] = [...(await w.outcomes(view.id)).values()];
    expect(org).toMatchObject({ execution_result: 2 });
    const rows = await w.transferRows(view.id);
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toMatchObject({ execution_result: 2, execution_reason: 'DEPENDENCY_FAILED' });
    expect(await managerOf(w, sub1)).toBe(oldHead);
    expect(await managerOf(w, newHead)).toBeNull();
  });
});
