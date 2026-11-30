/**
 * BE-11c2-a 第 2 轮返工（Codex 审查 P2-01～P2-04、P2-07～P2-10）：生成行与手写行同一授权口径、
 * 候选员工先审范围再判 409 / 413、重放复核生成行授权依据、虚线经理保留、默认经理按本单叠树、暂存行跟随来源。
 * 红测都落在业务断言上（状态码 / 落库 / 执行结果），不依赖未实现的函数名。
 */
import { randomUUID } from 'node:crypto';
import { runEmploymentActivations } from '@italent/api';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { findCurrentRecord } from '../../apps/api/src/modules/employment/read-model.js';
import { setup, storedRows } from './AC-OA-02-05-support.js';
import { cloneStaff } from './AC-OA-exec-support.js';
import { BASE, expectError, onlyPeople } from './AC-OA-head-support.js';
import { rename } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const setupR2 = (label: string) => setup(testDb().db, label);
type Ctx = Awaited<ReturnType<typeof setupR2>>;

/** 上级组织换负责人（只改负责人，不勾联动）。 */
const superiorHead = (c: Ctx, personInChargeId: string) => ({
  entry: 'detail.change',
  adjustType: 2,
  targetOrgId: c.top,
  personInChargeId,
  transferOldHeadSubordinates: false,
  adjustNewHeadManager: false,
});
/** 拖拽已在本单的 unit 行到别的上级下（拖拽只改上级，不带负责人字段）。 */
const dragUnder = (c: Ctx, orgId: string) => ({
  entry: 'editor.drag',
  adjustType: 2,
  targetOrgId: c.unit,
  addEmployment: false,
  parent: { orgId },
});

const managerAt = (c: Ctx, employeeId: string, date = '2026-11-02') =>
  c.w.inTenant(async (tx) => (await findCurrentRecord(tx, c.w.tenant.id, employeeId, date))?.fields);

describe('P2-01 生成行的员工字段写权：与手写行同一份守卫', () => {
  it('撤 transferItems.employeeId 写权：手写 403、换负责人生成行同样 403，组织行与生成行都不落库', async () => {
    const { w, sub1, view, headChange } = await setupR2('r2-employee-field');
    w.access.deniedFields.add('transferItems.employeeId');

    await expectError(await w.addTransfer(view.id, w.transferBody(sub1, { orgId: w.b })), 403, 'FORBIDDEN');
    const generated = await w.addItem(view.id, headChange());

    await expectError(generated, 403, 'FORBIDDEN');
    expect(await w.rows(view.id)).toEqual([]);
    expect(await storedRows(w, view.id)).toEqual([]);
  });
});

describe('P2-10 生成行沿用来源组织行的按钮，不另要“编辑明细”按钮', () => {
  const DENIED = 'EditAdjustOrgDetailBtn';

  it('撤编辑明细按钮：组织行新增 / 修改负责人 / 删除仍成功，生成行随之生成与删除', async () => {
    const { w, view, headChange } = await setupR2('r2-button-org');
    w.access.deniedButtons.add(DENIED);
    expect((await w.addItem(view.id, rename(w.b))).status).toBe(201); // 无联动的组织行本来就不要这个按钮

    const created = await w.addItem(view.id, headChange({ adjustNewHeadManager: false }));
    expect(created.status, await created.clone().text()).toBe(201);
    const itemId = ((await created.json()) as { items: { id: string }[] }).items[0]!.id;
    expect(await storedRows(w, view.id)).toHaveLength(2);

    const patched = await w.patchItem(view.id, itemId, { adjustNewHeadManager: true });
    expect(patched.status, await patched.clone().text()).toBe(200);
    expect(await storedRows(w, view.id)).toHaveLength(3);

    const removed = await w.deleteItem(view.id, itemId);
    expect(removed.status, await removed.clone().text()).toBe(200);
    expect(await storedRows(w, view.id)).toEqual([]);
  });

  it('拖拽入口同样不另要编辑明细按钮；手写调动行仍要', async () => {
    const c = await setupR2('r2-button-drag');
    const { w, sub1, view, headChange, orgUnder, boss } = c;
    const other = await orgUnder(w.a, boss);
    await w.item(view.id, headChange());
    w.access.deniedButtons.add(DENIED);

    const dragged = await w.addItem(view.id, dragUnder(c, other));

    expect(dragged.status, await dragged.clone().text()).toBe(200);
    expect(await storedRows(w, view.id)).toHaveLength(3);
    await expectError(await w.addTransfer(view.id, w.transferBody(sub1, { orgId: w.b })), 403, 'FORBIDDEN');
  });

  it('来源员工的独立守卫保留：撤 Transfer.Hr 后生成行仍 403', async () => {
    const { w, view, headChange } = await setupR2('r2-button-hr');
    w.access.deniedButtons.add('Transfer.Hr');

    await expectError(await w.addItem(view.id, headChange()), 403, 'FORBIDDEN');
    expect(await storedRows(w, view.id)).toEqual([]);
  });
});

describe('P2-02 候选员工与已有行先审范围，再判 409 / 413；错误体不泄露范围外信息', () => {
  it('范围外下属已有手写行：整次 404，响应里没有该员工 ID，不落组织行', async () => {
    const { w, sub1, sub2, newHead, unit, view, headChange } = await setupR2('r2-scope-duplicate');
    await w.transfer(view.id, w.transferBody(sub1, { orgId: w.b }));
    w.access.employment = onlyPeople(unit, sub2, newHead);

    const res = await w.addItem(view.id, headChange());

    const text = await res.clone().text();
    await expectError(res, 404, 'NOT_FOUND');
    expect(text).not.toContain(sub1);
    expect(await w.rows(view.id)).toEqual([]);
  });

  it('范围内同样的重复：409 仍报 ORG_ADJUSTMENT_ITEM_DUPLICATE（对照）', async () => {
    const { w, sub1, view, headChange } = await setupR2('r2-scope-duplicate-in');
    await w.transfer(view.id, w.transferBody(sub1, { orgId: w.b }));

    await expectError(await w.addItem(view.id, headChange()), 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_DUPLICATE');
  });

  it('范围外下属 + 已有 499 行：先 404，不报 413，也不回显总行数', async () => {
    const { w, sub2, newHead, unit, view, headChange } = await setupR2('r2-scope-limit');
    const filler = await w.staff(w.a);
    await w.seedMany(view.id, filler, 499);
    w.access.employment = onlyPeople(unit, sub2, newHead, filler);

    const res = await w.addItem(view.id, headChange());

    const text = await res.clone().text();
    await expectError(res, 404, 'NOT_FOUND');
    expect(text).not.toContain('502');
  });

  it('范围内超限：413 带 limit，不带 count（count 会包含生成行条数，不再回显）', async () => {
    const { w, view, headChange } = await setupR2('r2-limit-in-scope');
    await w.seedMany(view.id, await w.staff(w.a), 499);

    const res = await w.addItem(view.id, headChange());

    const body = (await res.json()) as { error?: { details?: Record<string, unknown> } };
    expect(res.status, JSON.stringify(body)).toBe(413);
    expect(body.error?.details).toMatchObject({ reason: 'ORG_ADJUSTMENT_LIMIT_EXCEEDED', limit: 500 });
    expect(body.error?.details).not.toHaveProperty('count');
  });
});

describe('P2-03 重放复核本条命令实际生成 / 替换 / 删除的生成行授权依据', () => {
  const orgItems = (id: string) => `${BASE}/${id}/org-items`;
  const send = (c: Ctx, method: string, path: string, key: string, ifMatch: number, body?: unknown) =>
    c.w.call(method, path, { ifMatch, ...(body === undefined ? {} : { body }), idempotencyKey: key });

  it('普通组织命令不因后来无关的生成行授权变化而重放失败', async () => {
    const c = await setupR2('r2-replay-ordinary');
    const { w, view, headChange } = c;
    const key = randomUUID();
    const body = rename(w.b);
    const rev = (await w.stored(view.id))!.revision;
    const first = await send(c, 'POST', orgItems(view.id), key, rev, body);
    expect(first.status, await first.clone().text()).toBe(201);
    await w.item(view.id, headChange());

    w.access.deniedFields.add('transferItems.directManagerId');
    const replay = await send(c, 'POST', orgItems(view.id), key, rev, body);

    expect(replay.status, await replay.clone().text()).toBe(201);
  });

  it('生成命令重放：收回生成行写权 → 403；回执里不带内部授权依据', async () => {
    const c = await setupR2('r2-replay-generated');
    const { w, view, headChange } = c;
    const key = randomUUID();
    const rev = (await w.stored(view.id))!.revision;
    const first = await send(c, 'POST', orgItems(view.id), key, rev, headChange());
    expect(first.status, await first.clone().text()).toBe(201);
    expect(JSON.stringify(await first.json())).not.toMatch(/generated|basis/i);

    w.access.deniedFields.add('transferItems.directManagerId');
    await expectError(await send(c, 'POST', orgItems(view.id), key, rev, headChange()), 403, 'FORBIDDEN');
  });

  it('DELETE 重放：被连带删除的生成行是旧值，员工移出范围后 → 404', async () => {
    const c = await setupR2('r2-replay-delete');
    const { w, view, headChange, unit, sub2, newHead } = c;
    const created = await w.item(view.id, headChange());
    const path = `${orgItems(view.id)}/${created.items[0]!.id}`;
    const key = randomUUID();
    const rev = (await w.stored(view.id))!.revision;
    const first = await send(c, 'DELETE', path, key, rev);
    expect(first.status, await first.clone().text()).toBe(200);

    w.access.employment = onlyPeople(unit, sub2, newHead);
    await expectError(await send(c, 'DELETE', path, key, rev), 404, 'NOT_FOUND');
  });

  it('PATCH 关闭联动重放：被删掉的生成行是旧值，员工移出范围后 → 404', async () => {
    const c = await setupR2('r2-replay-close');
    const { w, view, headChange, unit, sub2, newHead } = c;
    const created = await w.item(view.id, headChange({ adjustNewHeadManager: false }));
    const path = `${orgItems(view.id)}/${created.items[0]!.id}`;
    const key = randomUUID();
    const rev = (await w.stored(view.id))!.revision;
    const body = { transferOldHeadSubordinates: false };
    const first = await send(c, 'PATCH', path, key, rev, body);
    expect(first.status, await first.clone().text()).toBe(200);

    w.access.employment = onlyPeople(unit, sub2, newHead);
    await expectError(await send(c, 'PATCH', path, key, rev, body), 404, 'NOT_FOUND');
  });
});

describe('P2-04 生成的调动执行后保留生效日的虚线经理', () => {
  it('下属原有虚线经理：执行后当日与之后读回仍是原虚线经理，直线经理已换', async () => {
    const c = await setupR2('r2-dotted');
    const { w, newHead, boss, unit, oldHead, view, headChange } = c;
    const dotted = await w.staff(w.a);
    const created = await w.employee(`ZZ_虚线下属${uniqueSuffix()}`);
    const sub1 = created.id;
    await w.hire(sub1, { departmentId: unit, directManagerId: oldHead, dottedManagerId: dotted });
    expect((await managerAt(c, sub1))?.dottedManagerId).toBe(dotted);
    await w.item(view.id, headChange());
    await w.submitted(view.id);
    await w.acted(view.id, w.hrbp, 'approve');
    await w.acted(view.id, w.head, 'approve');

    await w.run();
    await runEmploymentActivations(
      testDb().db,
      cmd(),
      { tenantId: w.tenant.id },
      { clock: () => new Date('2026-11-01T12:00:00Z') },
    );

    for (const date of ['2026-11-02', '2027-06-01']) {
      expect(await managerAt(c, sub1, date)).toMatchObject({ directManagerId: newHead, dottedManagerId: dotted });
    }
    expect((await managerAt(c, newHead))?.directManagerId).toBe(boss);
  });
});

describe('P2-07 新负责人的默认经理取本单叠树后的上级组织负责人（OA-R4）', () => {
  const newHeadRow = async (c: Ctx) =>
    (await storedRows(c.w, c.view.id)).find((row) => row.generated_reason === 'new_head_manager');

  it('先写上级组织换负责人、再写下级：默认经理是上级的新负责人', async () => {
    const c = await setupR2('r2-superior-first');
    const boss2 = await c.w.staff(c.top);
    await c.w.item(c.view.id, superiorHead(c, boss2));

    await c.w.item(c.view.id, c.headChange({ transferOldHeadSubordinates: false }));

    expect((await newHeadRow(c))?.direct_manager_id).toBe(boss2);
  });

  it('先写下级、再写上级组织换负责人：下级生成行按新上级重算', async () => {
    const c = await setupR2('r2-subordinate-first');
    const boss2 = await c.w.staff(c.top);
    await c.w.item(c.view.id, c.headChange({ transferOldHeadSubordinates: false }));
    expect((await newHeadRow(c))?.direct_manager_id).toBe(c.boss);

    await c.w.item(c.view.id, superiorHead(c, boss2));

    expect((await newHeadRow(c))?.direct_manager_id).toBe(boss2);
  });

  it('拖拽改变上级：默认经理是新上级组织的负责人', async () => {
    const c = await setupR2('r2-drag-superior');
    const boss3 = await c.w.staff(c.w.a);
    const other = await c.orgUnder(c.w.a, boss3);
    await c.w.item(c.view.id, c.headChange({ transferOldHeadSubordinates: false }));
    expect((await newHeadRow(c))?.direct_manager_id).toBe(c.boss);

    const res = await c.w.addItem(c.view.id, dragUnder(c, other));

    expect(res.status, await res.clone().text()).toBe(200);
    expect((await newHeadRow(c))?.direct_manager_id).toBe(boss3);
  });

  it('显式 newHeadManagerId 优先于上级负责人，上级换人后不被覆盖', async () => {
    const c = await setupR2('r2-explicit-manager');
    const [chosen, boss2] = [await c.w.staff(c.w.a), await c.w.staff(c.top)];
    await c.w.item(c.view.id, c.headChange({ transferOldHeadSubordinates: false, newHeadManagerId: chosen }));

    await c.w.item(c.view.id, superiorHead(c, boss2));

    expect((await newHeadRow(c))?.direct_manager_id).toBe(chosen);
  });
});

describe('P2-08 下属候选在 SQL 里排除新负责人，再截断', () => {
  /** 新负责人取候选里 ID 最小者：必在 ORDER BY ... LIMIT 的窗口内，原实现会被截断窗口吃掉一个名额。 */
  async function crowd(c: Ctx, total: number) {
    const clones = await cloneStaff(testDb().db, c.w.tenant.id, c.sub1, total - 2);
    const everyone = [c.sub1, c.sub2, ...clones].sort();
    return everyone[0]!;
  }

  it('真实 500 名下属（不含新负责人）：刚好 500 行，写入成功', async () => {
    const c = await setupR2('r2-crowd-500');
    const head = await crowd(c, 501);

    const res = await c.w.addItem(c.view.id, c.headChange({ personInChargeId: head, adjustNewHeadManager: false }));

    expect(res.status, await res.clone().text()).toBe(201);
    expect(await storedRows(c.w, c.view.id)).toHaveLength(500);
  }, 180_000);

  it('真实 501 名下属：413，不能因新负责人占了截断窗口而少生成一行后放行', async () => {
    const c = await setupR2('r2-crowd-501');
    const head = await crowd(c, 502);

    const res = await c.w.addItem(c.view.id, c.headChange({ personInChargeId: head, adjustNewHeadManager: false }));

    await expectError(res, 413, 'PAYLOAD_TOO_LARGE', 'ORG_ADJUSTMENT_LIMIT_EXCEEDED');
    expect(await storedRows(c.w, c.view.id)).toEqual([]);
  }, 180_000);

  it('真实 501 名下属同时与手写行同员工：仍按超限 413 拒绝', async () => {
    const c = await setupR2('r2-crowd-clash');
    const head = await crowd(c, 502);
    await c.w.transfer(c.view.id, c.w.transferBody(c.sub2, { orgId: c.w.b }));

    const res = await c.w.addItem(c.view.id, c.headChange({ personInChargeId: head, adjustNewHeadManager: false }));

    await expectError(res, 413, 'PAYLOAD_TOO_LARGE', 'ORG_ADJUSTMENT_LIMIT_EXCEEDED');
  }, 180_000);
});

describe('P2-09 暂存的组织行：生成行跟随暂存状态', () => {
  it('暂存行写入时就生成并授权生成行（占 500 行额度）；超限同样 413', async () => {
    const c = await setupR2('r2-staged-generate');

    await c.w.item(c.view.id, c.headChange({ isStaged: true }));

    expect(await storedRows(c.w, c.view.id)).toHaveLength(3);
    const other = await setupR2('r2-staged-limit');
    await other.w.seedMany(other.view.id, await other.w.staff(other.w.a), 499);
    const res = await other.w.addItem(other.view.id, other.headChange({ isStaged: true }));
    await expectError(res, 413, 'PAYLOAD_TOO_LARGE', 'ORG_ADJUSTMENT_LIMIT_EXCEEDED');
  });

  it('执行：暂存行的生成行不进数据量、暂停范围、执行组，也不改任何人的经理', async () => {
    const c = await setupR2('r2-staged-execute');
    const { w, view, sub1, oldHead } = c;
    await w.item(view.id, c.headChange({ isStaged: true }));
    await w.item(view.id, rename(w.b));
    await w.submitted(view.id);
    await w.acted(view.id, w.hrbp, 'approve');
    await w.acted(view.id, w.head, 'approve');

    await w.run();

    const generated = (await storedRows(w, view.id)).length;
    expect(generated).toBe(3);
    const rows = await w.transferRows(view.id);
    for (const row of rows) expect(row.execution_result).toBeNull();
    expect((await w.headRow(view.id)).data_volume).toBe(1);
    const grouped = await w.inTenant(async (tx) =>
      resultRows<{ n: number }>(
        await tx.execute(sql`SELECT count(*)::int AS n FROM org_adjustment_scope_orgs
          WHERE adjustment_id = ${view.id} AND group_item_id IN (${sql.join(
            rows.map((row) => sql`${row.id}::uuid`),
            sql`, `,
          )})`),
      ),
    );
    expect(grouped[0]!.n).toBe(0);
    expect((await managerAt(c, sub1))?.directManagerId).toBe(oldHead);
  });
});
