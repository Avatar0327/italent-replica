/**
 * BE-11c2-a 第 4 轮（审查 P2-02 / 04 / 06 / 09 / 11 / 12，按结构修）：错误出口按查看权与可见行裁剪、换负责人先复核
 * 受影响行的范围再判经理、只读虚线经理走继承、生成依据（来源与上级负责人、生效日）在提交 / 同意关口统一核对、
 * 暂存来源的生成行只做授权与格式校验、审批中拒绝间接改变下级联动的编辑、暂存行同样校验经理开关组合。
 * 红测都落在业务断言上（状态码 / 落库 / 执行结果），不依赖未实现的函数名。
 */
import { runEmploymentActivations } from '@italent/api';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { findCurrentRecord } from '../../apps/api/src/modules/employment/read-model.js';
import { PRESET_FORM, setup, storedRows } from './AC-OA-02-05-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { cloneStaff } from './AC-OA-exec-support.js';
import { bodyOf, expectError, only, onlyPeople } from './AC-OA-head-support.js';
import { rename } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const setupR4 = (label: string, options: Parameters<typeof setup>[2] = {}) => setup(testDb().db, label, options);
type Ctx = Awaited<ReturnType<typeof setupR4>>;

const BASELINE_CHANGED = 'ORG_ADJUSTMENT_BASELINE_CHANGED';
const LINKAGE_EDIT = 'ORG_ADJUSTMENT_HEAD_LINKAGE_EDIT_NOT_AVAILABLE';

/** 上级组织 top 换负责人（不勾联动）。 */
const superiorHead = (c: Ctx, personInChargeId: string) => ({
  entry: 'detail.change',
  adjustType: 2,
  targetOrgId: c.top,
  personInChargeId,
  transferOldHeadSubordinates: false,
  adjustNewHeadManager: false,
});

/** 外部走任职业务接口改员工（生效日早于调整单生效日），使调动行建行时的员工基线过期。 */
async function externalChange(c: Ctx, employeeId: string, fields: Record<string, unknown>) {
  const [row] = await c.w.inTenant(async (tx) =>
    resultRows<{ revision: number }>(
      await tx.execute(sql`SELECT revision FROM employment_employees WHERE id = ${employeeId}::uuid`),
    ),
  );
  const res = await c.w.call('POST', `/api/tenant/employment/employees/${employeeId}/businesses`, {
    ifMatch: row!.revision,
    body: { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-01', fields },
  });
  expect(res.status, await res.clone().text()).toBe(201);
}

/** 外部直接改组织负责人（组织模块 PATCH，不经组织调整）。 */
async function externalHead(c: Ctx, orgId: string, personInChargeId: string, effectiveDate = '2026-10-01') {
  const res = await c.w.patchOrg(orgId, { personInChargeId, effectiveDate });
  expect(res.status, await res.clone().text()).toBe(200);
}

const ok = async (res: Response, status = 200) => expect(res.status, await res.clone().text()).toBe(status);

describe('P2-02 错误出口与经理判定：先复核范围，冲突 / 超限回执按查看权与可见行裁剪', () => {
  it('撤 transferItems.employeeId 查看权：生成与手写撞车的 409 都不带员工 ID；有查看权时带（对照）', async () => {
    const { w, sub1, view, headChange } = await setupR4('r4-dup-hidden-field');
    await w.transfer(view.id, w.transferBody(sub1, { orgId: w.b }));
    const visible = await w.addTransfer(view.id, w.transferBody(sub1, { orgId: w.b }));
    await expectError(visible, 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_DUPLICATE');
    expect((await bodyOf(visible)).error?.details?.employeeId).toBe(sub1);

    w.access.hiddenFields.add('transferItems.employeeId');
    for (const res of [
      await w.addItem(view.id, headChange()),
      await w.addTransfer(view.id, w.transferBody(sub1, { orgId: w.b })),
    ]) {
      const text = await res.clone().text();
      await expectError(res, 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_DUPLICATE');
      expect(text).not.toContain(sub1);
    }
    expect(await w.rows(view.id)).toEqual([]);
  });

  it('单内 500 条申请人看不到的生成行，手写 1 条：413 的 count 只计可见行，不回显 501', async () => {
    const { w, sub1, sub2, view, headChange } = await setupR4('r4-limit-hidden');
    const clones = await cloneStaff(testDb().db, w.tenant.id, sub1, 498);
    await w.item(view.id, headChange({ adjustNewHeadManager: false }));
    expect(await storedRows(w, view.id)).toHaveLength(500);
    const mine = await w.staff(w.a);
    w.access.employment = { ...only(w.a, w.b), terms: [{ dimension: 'management', orgIds: [w.a], personIds: [mine] }] };

    const res = await w.addTransfer(view.id, w.transferBody(mine, { orgId: w.b }));

    const text = await res.clone().text();
    await expectError(res, 413, 'PAYLOAD_TOO_LARGE', 'ORG_ADJUSTMENT_LIMIT_EXCEEDED');
    expect((await bodyOf(res)).error?.details?.count).toBe(1);
    expect(text).not.toContain('501');
    expect([sub2, ...clones].some((id) => text.includes(id))).toBe(false);
  }, 180_000);

  it('下级生成行的员工移出范围后，上级改成该下级的新负责人：与普通候选同为 404，不报 MANAGER_MISSING', async () => {
    const c = await setupR4('r4-manager-hidden');
    const { w, view, unit, sub1, sub2, newHead, headChange } = c;
    await w.item(view.id, headChange({ transferOldHeadSubordinates: false }));
    const before = await storedRows(w, view.id);
    const other = await w.staff(c.top);
    w.access.employment = onlyPeople(unit, sub1, sub2, other);

    for (const candidate of [other, newHead]) {
      const res = await w.addItem(view.id, superiorHead(c, candidate));
      const text = await res.clone().text();
      await expectError(res, 404, 'NOT_FOUND');
      expect(text).not.toContain('MANAGER_MISSING');
    }
    expect(await storedRows(w, view.id)).toEqual(before);
    expect(await w.rows(view.id)).toHaveLength(1);
  });
});

describe('P2-04 虚线经理只读的表单：生成调动到期执行成功，直线经理已换、虚线经理保留', () => {
  it('预置“部门内调岗”表单把虚线经理设为只读', async () => {
    const c = await setupR4('r4-dotted-readonly');
    const { w, newHead, unit, oldHead, view, headChange } = c;
    const form = await w.call('PUT', `/api/tenant/employment/transfers/forms/${PRESET_FORM}`, {
      ifMatch: 0,
      body: {
        name: `ZZ_只读虚线${uniqueSuffix()}`,
        group: 'transfer',
        fieldModes: { 'preset:dottedManagerId': 'readonly' },
      },
    });
    await ok(form);
    const dotted = await w.staff(w.a);
    const sub = (await w.employee(`ZZ_虚线下属${uniqueSuffix()}`)).id;
    await w.hire(sub, { departmentId: unit, directManagerId: oldHead, dottedManagerId: dotted });
    await w.item(view.id, headChange());
    await w.submitted(view.id);
    await w.acted(view.id, w.hrbp, 'approve');
    await w.acted(view.id, w.head, 'approve');

    await w.run();
    await runEmploymentActivations(
      testDb().db,
      cmd(),
      { tenantId: w.tenant.id },
      {
        clock: () => new Date('2026-11-01T12:00:00Z'),
      },
    );

    const mine = (await w.transferRows(view.id)).find((row) => row.employee_id === sub);
    expect(mine?.execution_reason ?? null).toBeNull();
    expect(mine?.execution_result).not.toBeNull();
    const fields = await w.inTenant(
      async (tx) => (await findCurrentRecord(tx, w.tenant.id, sub, '2026-11-02'))?.fields,
    );
    expect(fields).toMatchObject({ directManagerId: newHead, dottedManagerId: dotted });
  });
});

describe('P2-06 生成依据（来源 / 上级组织负责人、生效日）失效：提交关口 409，提示从来源行重新生成', () => {
  async function headMoved(label: string) {
    const c = await setupR4(label);
    const created = await c.w.item(c.view.id, c.headChange({ adjustNewHeadManager: false }));
    await externalHead(c, c.unit, await c.w.staff(c.unit));
    await expectError(await c.w.submit(c.view.id), 409, 'CONFLICT', BASELINE_CHANGED);
    return { c, itemId: created.items[0]!.id };
  }
  const stillStale = async (c: Ctx) => {
    const res = await c.w.submit(c.view.id);
    await expectError(res, 409, 'CONFLICT', BASELINE_CHANGED);
    expect((await bodyOf(res)).error?.message).toContain('重新生成');
  };

  it('外部换来源组织负责人后整单刷新：仍 409；从来源行重新生成后可提交', async () => {
    const { c, itemId } = await headMoved('r4-basis-rebase-all');
    await ok(await c.w.rebaseAll(c.view.id));

    await stillStale(c);
    await ok(await c.w.patchItem(c.view.id, itemId, { transferOldHeadSubordinates: false }));
    await ok(await c.w.patchItem(c.view.id, itemId, { transferOldHeadSubordinates: true }));
    await c.w.submitted(c.view.id);
  });

  it('外部换来源组织负责人后单行刷新来源组织行：仍 409', async () => {
    const { c, itemId } = await headMoved('r4-basis-rebase-item');
    await ok(await c.w.rebaseItem(c.view.id, itemId));

    await stillStale(c);
  });

  it('改生效日到上级组织新负责人版本之后：默认经理已变，提交 409', async () => {
    const c = await setupR4('r4-basis-date');
    await c.w.item(c.view.id, c.headChange({ transferOldHeadSubordinates: false }));
    await externalHead(c, c.top, await c.w.staff(c.top), '2026-11-15');
    const revision = (await c.w.stored(c.view.id))!.revision;
    await ok(await c.w.patch(c.view.id, { effectiveDate: '2026-12-01' }, revision));

    await stillStale(c);
  });

  // 同一份整单校验也挂在重提与同意关口：送审后上级组织外部换负责人（来源组织行自身基线不变），默认经理随之变化
  async function superiorMovedAfterSubmit(label: string) {
    const c = await setupR4(label);
    await c.w.item(c.view.id, c.headChange({ transferOldHeadSubordinates: false }));
    await c.w.submitted(c.view.id);
    return c;
  }
  const expectBasisStale = async (res: Response) => {
    const text = await res.clone().text();
    await expectError(res, 409, 'CONFLICT', BASELINE_CHANGED);
    expect(text).toContain('重新生成');
  };

  it('驳回后上级组织外部换负责人：重提 409，提示从来源行重新生成', async () => {
    const c = await superiorMovedAfterSubmit('r4-basis-resubmit');
    await c.w.acted(c.view.id, c.w.hrbp, 'reject');
    await externalHead(c, c.top, await c.w.staff(c.top));

    await expectBasisStale(await c.w.instanceAction(c.view.id, 'resubmit'));
  });

  it('审批中上级组织外部换负责人：同意 409，审批状态不变', async () => {
    const c = await superiorMovedAfterSubmit('r4-basis-approve');
    await externalHead(c, c.top, await c.w.staff(c.top));

    await expectBasisStale(await c.w.act(c.view.id, c.w.hrbp, 'approve'));
    expect((await c.w.state(c.view.id)).approval).toBe(1);
  });
});

describe('P2-09暂存来源的生成行：提交 / 同意只做授权与格式校验，转正式后照常拦截', () => {
  /** 一条正式改名 + 一条换负责人（暂存或正式），再让生成行的一名下属外部换经理（员工基线过期）。 */
  async function staleUnder(label: string, isStaged: boolean) {
    const c = await setupR4(label);
    await c.w.item(c.view.id, rename(c.w.b));
    await c.w.item(c.view.id, c.headChange({ isStaged }));
    await externalChange(c, c.sub1, { directManagerId: c.boss });
    return c;
  }

  it('暂存行的生成行员工基线过期：整单仍能提交并同意', async () => {
    const c = await staleUnder('r4-staged-submit', true);

    await c.w.submitted(c.view.id);
    await c.w.acted(c.view.id, c.w.hrbp, 'approve');
    await c.w.acted(c.view.id, c.w.head, 'approve');
  });

  // 暂存标记只在新增时给（PATCH / 审批编辑都不能改），“转正式”即以正式行写入同一内容
  it('对照：来源是正式行时，同样过期的生成行提交 409', async () => {
    const c = await staleUnder('r4-staged-formal', false);

    await expectError(await c.w.submit(c.view.id), 409, 'CONFLICT', BASELINE_CHANGED);
  });
});

describe('P2-11 审批中拒绝会改变其他行联动结果的编辑（DEC-1029）', () => {
  async function approving(label: string, subordinate: (c: Ctx) => Promise<Record<string, unknown>>) {
    const c = await setupR4(label, { nodes: oaNodes([{ editableFields: ['orgItems.personInChargeId'] }]) });
    const top = await c.w.item(c.view.id, superiorHead(c, await c.w.staff(c.top)));
    await c.w.item(c.view.id, c.headChange(await subordinate(c)));
    await c.w.submitted(c.view.id);
    const before = { rows: await storedRows(c.w, c.view.id), items: await c.w.rows(c.view.id) };
    const res = await c.w.act(c.view.id, c.w.hrbp, 'edit', {
      fields: { 'orgItems.personInChargeId': [{ itemId: top.items[0]!.id, value: await c.w.staff(c.top) }] },
    });
    return { c, res, before };
  }

  it('改上级负责人致下级默认经理生成行变化：400，组织行与生成行都不变', async () => {
    const { c, res, before } = await approving('r4-edit-superior', async () => ({
      transferOldHeadSubordinates: false,
    }));

    await expectError(res, 400, 'VALIDATION_FAILED', LINKAGE_EDIT);
    expect(await storedRows(c.w, c.view.id)).toEqual(before.rows);
    expect(await c.w.rows(c.view.id)).toEqual(before.items);
  });

  it('对照：下级显式指定了新负责人经理，不受上级负责人影响，编辑成功', async () => {
    const { c, res, before } = await approving('r4-edit-explicit', async (ctx) => ({
      transferOldHeadSubordinates: false,
      newHeadManagerId: await ctx.w.staff(ctx.w.a),
    }));

    await ok(res);
    expect(await storedRows(c.w, c.view.id)).toEqual(before.rows);
  });
});

describe('P2-12 暂存行同样拒绝“开关关闭却指定新负责人经理”（DEC-1030 A）', () => {
  const fieldError = async (res: Response) => {
    await expectError(res, 400, 'VALIDATION_FAILED');
    expect((await bodyOf(res)).error?.details?.fields).toHaveProperty('newHeadManagerId');
  };

  it('暂存 POST：400，组织行与生成行都不落库', async () => {
    const c = await setupR4('r4-staged-post');
    const body = c.headChange({ isStaged: true, adjustNewHeadManager: false, newHeadManagerId: c.boss });

    await fieldError(await c.w.addItem(c.view.id, body));
    expect(await c.w.rows(c.view.id)).toEqual([]);
    expect(await storedRows(c.w, c.view.id)).toEqual([]);
  });

  it('暂存 PATCH：400，组织行与生成行不变', async () => {
    const c = await setupR4('r4-staged-patch');
    const created = await c.w.item(c.view.id, c.headChange({ isStaged: true, adjustNewHeadManager: false }));
    const before = { rows: await storedRows(c.w, c.view.id), items: await c.w.rows(c.view.id) };

    await fieldError(await c.w.patchItem(c.view.id, created.items[0]!.id, { newHeadManagerId: c.boss }));
    expect(await storedRows(c.w, c.view.id)).toEqual(before.rows);
    expect(await c.w.rows(c.view.id)).toEqual(before.items);
  });
});
