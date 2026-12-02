/**
 * BE-11c2-a 第 5 轮（审查 P2-06 / 11）：执行写任职前按提交关口同一套依据复核生成行；审批中编辑按生成逻辑的上级解析
 * 比较下级实际默认经理。红测都落在业务断言上（状态码 / 落库 / 执行结果）。P2-02 的 413 / 403 对照第 6 轮改用真实权限，
 * 见 AC-OA-02-05-generated-r6.test.ts。
 */
import { runEmploymentActivations } from '@italent/api';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { findCurrentRecord } from '../../apps/api/src/modules/employment/read-model.js';
import { setup, storedRows } from './AC-OA-02-05-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { E } from './AC-OA-exec-support.js';
import { expectError } from './AC-OA-head-support.js';
import { newOrg, rename } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { cmd } from './support/tenant-api.js';

const testDb = useTestDb();
const setupR5 = (label: string, options: Parameters<typeof setup>[2] = {}) => setup(testDb().db, label, options);
type Ctx = Awaited<ReturnType<typeof setupR5>>;

const LINKAGE_EDIT = 'ORG_ADJUSTMENT_HEAD_LINKAGE_EDIT_NOT_AVAILABLE';
const ok = async (res: Response, status = 200) => expect(res.status, await res.clone().text()).toBe(status);

/** 上级组织 top 换负责人（不勾联动）。 */
const superiorHead = (c: Ctx, personInChargeId: string) => ({
  entry: 'detail.change',
  adjustType: 2,
  targetOrgId: c.top,
  personInChargeId,
  transferOldHeadSubordinates: false,
  adjustNewHeadManager: false,
});

/** 组织行落库内容（含负责人），用于“拒绝后未写入”的比对。 */
const orgItems = (c: Ctx) =>
  c.w.inTenant(async (tx) =>
    resultRows<{ id: string; person_in_charge_id: string | null }>(
      await tx.execute(sql`SELECT id, seq, adjust_type, target_org_id, parent_item_id, is_staged, name,
          person_in_charge_id FROM org_adjustment_org_items WHERE adjustment_id = ${c.view.id} ORDER BY seq`),
    ),
  );

describe('P2-06 执行写任职前复核生成依据：终审后上级组织负责人变了，到期不写旧经理', () => {
  /** 新负责人一行（默认经理取 top 的负责人）；`superior` 给出时本单另有一条正式行把 top 负责人换成它。 */
  async function approved(label: string, superior = false) {
    const c = await setupR5(label);
    const planned = superior ? await c.w.staff(c.top) : c.boss;
    if (superior) await c.w.item(c.view.id, superiorHead(c, planned));
    await c.w.item(c.view.id, c.headChange({ transferOldHeadSubordinates: false }));
    expect((await storedRows(c.w, c.view.id)).map((row) => row.direct_manager_id)).toEqual([planned]);
    await c.w.submitted(c.view.id);
    await c.w.acted(c.view.id, c.w.hrbp, 'approve');
    await c.w.acted(c.view.id, c.w.head, 'approve');
    return { c, planned };
  }
  /** 终审后从组织模块直接换 top 负责人，新版本（10-01）早于单据生效日（11-01）。 */
  async function moveTop(c: Ctx) {
    const res = await c.w.patchOrg(c.top, { personInChargeId: await c.w.staff(c.top), effectiveDate: '2026-10-01' });
    expect(res.status, await res.clone().text()).toBe(200);
  }
  /** 到期执行并落地任职；返回新负责人那条生成行的执行结果与生效后的直线经理。 */
  async function due(c: Ctx) {
    await c.w.run();
    const clock = () => new Date(`${E}T12:00:00Z`);
    await runEmploymentActivations(testDb().db, cmd(), { tenantId: c.w.tenant.id }, { clock });
    const row = (await c.w.transferRows(c.view.id)).find((entry) => entry.employee_id === c.newHead);
    const manager = await c.w.inTenant(
      async (tx) => (await findCurrentRecord(tx, c.w.tenant.id, c.newHead, '2026-11-02'))?.fields.directManagerId,
    );
    return { row, manager: manager ?? null };
  }

  it('外部换 top 负责人：生成行记 BASELINE_CHANGED，新负责人的直线经理没有被写成旧上级负责人', async () => {
    const { c, planned } = await approved('r5-exec-external');
    await moveTop(c);

    const { row, manager } = await due(c);
    expect(row).toMatchObject({ execution_result: 2, execution_reason: 'BASELINE_CHANGED' });
    expect(row?.created_business_id ?? null).toBeNull();
    expect(manager).not.toBe(planned);
    expect(manager).toBeNull();
  });

  it('对照：本单内 top 换负责人的行先行执行，生成行按它执行成功', async () => {
    const { c, planned } = await approved('r5-exec-superior', true);

    const { row, manager } = await due(c);
    expect(row).toMatchObject({ execution_result: 1, execution_reason: null });
    expect(manager).toBe(planned);
  });

  it('本单内 top 换负责人的行因外部修改未执行成功：生成行同样 BASELINE_CHANGED，不写计划中的经理', async () => {
    const { c, planned } = await approved('r5-exec-superior-failed', true);
    await moveTop(c);

    const { row, manager } = await due(c);
    expect(row).toMatchObject({ execution_result: 2, execution_reason: 'BASELINE_CHANGED' });
    expect(manager).not.toBe(planned);
  });
});

describe('P2-11 审批中编辑：按生成逻辑的上级解析比较下级实际默认经理，只有结果变了才拒绝', () => {
  const approving = (label: string) =>
    setupR5(label, { nodes: oaNodes([{ editableFields: ['orgItems.personInChargeId'] }]) });
  const snapshot = async (c: Ctx) => ({ rows: await storedRows(c.w, c.view.id), items: await orgItems(c) });
  const editHead = (c: Ctx, itemId: string, value: string) =>
    c.w.act(c.view.id, c.w.hrbp, 'edit', { fields: { 'orgItems.personInChargeId': [{ itemId, value }] } });

  it('正式上级行原本只改名，审批人把负责人填成现任负责人：下级默认经理不变，放行', async () => {
    const c = await approving('r5-edit-same-head');
    const top = (await c.w.item(c.view.id, rename(c.top))).items[0]!.id;
    await c.w.item(c.view.id, c.headChange({ transferOldHeadSubordinates: false }));
    await c.w.submitted(c.view.id);
    const before = await snapshot(c);

    await ok(await editHead(c, top, c.boss));
    expect(await storedRows(c.w, c.view.id)).toEqual(before.rows);
    expect((await orgItems(c)).find((item) => item.id === top)?.person_in_charge_id).toBe(c.boss);
  });

  it('暂存下级经 parentItemId 引用同单暂存上级，改上级负责人：400，组织行与生成行都不变', async () => {
    const c = await approving('r5-edit-staged-parent');
    const [first, second] = [await c.w.staff(c.top), await c.w.staff(c.top)];
    await c.w.item(c.view.id, rename(c.w.b));
    const upper = newOrg(c.top, { isStaged: true, personInChargeId: first });
    const parent = (await c.w.item(c.view.id, upper)).items[0]!.id;
    const lower = c.headChange({ isStaged: true, transferOldHeadSubordinates: false, parent: { itemId: parent } });
    await c.w.item(c.view.id, lower);
    expect((await storedRows(c.w, c.view.id)).map((row) => row.direct_manager_id)).toEqual([first]);
    await c.w.submitted(c.view.id);
    const before = await snapshot(c);

    const res = await editHead(c, parent, second);
    await expectError(res, 400, 'VALIDATION_FAILED', LINKAGE_EDIT);
    expect(await storedRows(c.w, c.view.id)).toEqual(before.rows);
    expect(await orgItems(c)).toEqual(before.items);
  });
});
