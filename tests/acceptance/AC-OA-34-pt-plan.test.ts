/** BE-11e2 片 4，DEC-1597。仅在集成用例替换生产关口的计数，取数、判权、落点、台账都走产品代码。 */
import { randomUUID } from 'node:crypto';
import { orgAdjustmentPartTimeItems, sql } from '@italent/db';
import { addDays, PART_TIME_BUTTONS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { afterEach, expect, it, vi } from 'vitest';
import * as store from '../../apps/api/src/modules/employment/part-time/store.js';
import { orgSubtreeAt } from '../../apps/api/src/modules/org/employment-linkage.js';
import { generate } from '../../apps/api/src/modules/org-adjustment/deactivation-transfer.js';
import { loadWorld } from '../../apps/api/src/modules/org-adjustment/item-tree.js';
import { loadAdjustment } from '../../apps/api/src/modules/org-adjustment/service.js';
import { transferGate } from '../../apps/api/src/modules/org-adjustment/transfer-access.js';
import { FORM_ID } from './AC-OA-11cb-support.js';
import {
  loadPartTimes,
  newPartTimeItem,
  readPartTimeSource,
} from '../../apps/api/src/modules/org-adjustment/part-time-items.js';
import { registerPartTimeRoutes } from '../../apps/api/src/modules/org-adjustment/part-time-routes.js';
import { ORG_ADJUSTMENT_PART_TIME_POLICIES } from '../../apps/api/src/modules/org-adjustment/policy.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { allowDuplicateNames, deactivationWorld, type DeactivationWorld } from './AC-OA-33-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { ALL, BASE, bodyOf, expectError, only } from './AC-OA-head-support.js';
import { newOrg, stop } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { insertPartTimeRecord, type PartTimeInput } from './AC-PT-support.js';
import { tenantApi } from './support/tenant-api.js';

const db = useTestDb();
const blocked = 'ORG_ADJUSTMENT_TRANSFER_NOT_AVAILABLE';
const generated = 'ORG_ADJUSTMENT_ITEM_GENERATED';
const stale = 'ORG_ADJUSTMENT_BASELINE_CHANGED';
const openPlan = () => vi.spyOn(store, 'countDepartmentPartTimes').mockResolvedValue(new Map());
afterEach(() => {
  vi.restoreAllMocks();
});

async function ok(res: Response, status = 200) {
  expect(res.status, await res.clone().text()).toBe(status);
  return res;
}

async function fixture(label: string) {
  const w = await deactivationWorld(db().db, label, {
    nodes: oaNodes([{ editableFields: ['effectiveDate', 'partTimeItems.departmentId'] }]),
  });
  const { id, effectiveDate: date } = w.view;
  const tenantId = w.tenant.id;
  const employeeId = await w.hireIn(w.a);
  const record = (input: PartTimeInput = {}, who = employeeId) =>
    w.inTenant((tx) =>
      insertPartTimeRecord(tx, {
        tenantId,
        employeeId: who,
        departmentId: w.sub,
        startDate: addDays(date, -10),
        ...input,
      }),
    );
  const rows = () => w.inTenant((tx) => loadPartTimes(tx, tenantId, id));
  const planState = async () => ({ rows: await rows(), mark: await w.mark(), audit: await w.itemAudits(id) });
  const api = tenantApi(w.db, {
    clock: w.clock,
    authorize: w.authorize,
    routePolicies: [ORG_ADJUSTMENT_PART_TIME_POLICIES],
    tenantRoutes: [registerPartTimeRoutes],
  });
  const part = async (method: string, itemId: string, body?: object) =>
    api.request(method, `${BASE}/${id}/part-time-items${itemId ? `/${itemId}` : ''}`, {
      tenant: tenantId,
      user: w.hr.id,
      ifMatch: await w.revisionOf(id),
      body,
    });
  const bump = (recordId: string) =>
    w.inTenant((tx) => store.bumpPartTimeRevision(tx, { tenantId }, { id: recordId, employeeId, revision: 1 }));
  return { ...w, id, tenantId, date, employeeId, record, parts: rows, planState, part, bump };
}

type World = Awaited<ReturnType<typeof fixture>>;
const orgScope = (...orgIds: string[]) => ({
  ...EMPTY_SCOPE,
  hasDataPermission: true,
  terms: [{ dimension: 'organization' as const, orgIds, personIds: [] }],
});
const lead = async (w: DeactivationWorld) => (await w.rows(w.view.id)).find((r) => r.target_org_id === w.src)!.id;

it('AC-OA-34 整支按记录生成，主职与兼职共用复制，借调匹配、外派无职位，结束日含当天', async () => {
  const w = await fixture('plan-branch');
  const p = await w.position(w.src, '同源');
  const q = await w.position(w.sub, '匹配');
  const target = await w.position(w.b, '匹配');
  const inside = await w.hireIn(w.src, p.id);
  const third = await w.hireIn(w.b);
  const a = await w.record({ departmentId: w.src, positionId: p.id, endDate: w.date }, inside);
  const b = await w.record({ serviceType: 'secondment', positionId: q.id, startDate: w.date });
  const c = await w.record({ serviceType: 'expatriate' }, third);
  const d = await w.record({ endDate: addDays(w.date, 3) });
  await w.record({ departmentId: w.a });
  await w.record({ endDate: addDays(w.date, -1) });
  await w.record({ endDate: addDays(w.date, -2) });
  await w.bump(d);
  openPlan();
  await ok(await w.addStop(), 201);
  const owner = await lead(w);
  const copies = (await w.positionRows()).filter((r) => r.adjust_type === 4);
  expect(copies).toMatchObject([{ source_position_id: p.id, org_id: w.b }]);
  const copy = copies[0]!.id;
  expect(await w.transfers()).toMatchObject([{ employee_id: inside, position_item_id: copy }]);
  const rows = await w.parts();
  expect(rows).toHaveLength(4);
  expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
  for (const [recordId, who, org, pos, end, revision, matched, copied] of [
    [a, inside, w.src, p.id, w.date, 1, null, copy],
    [b, w.employeeId, w.sub, q.id, null, 1, target.id, null],
    [c, third, w.sub, null, null, 1, null, null],
    [d, w.employeeId, w.sub, null, addDays(w.date, 3), 2, null, null],
  ] as const) {
    expect(rows.find((row) => row.partTimeRecordId === recordId)).toEqual({
      id: expect.any(String),
      seq: expect.any(Number),
      tenantId: w.tenantId,
      adjustmentId: w.id,
      operation: 3,
      employeeId: who,
      partTimeRecordId: recordId,
      baseRecordRevision: revision,
      baseDepartmentId: org,
      basePositionId: pos,
      baseEndDate: end,
      generatedByItemId: owner,
      departmentId: w.b,
      departmentItemId: null,
      positionId: matched,
      positionItemId: copied,
      endDate: addDays(w.date, -1),
      createdRecordId: null,
      execPhase: 0,
      executionResult: null,
      executionReason: null,
      executionMessage: null,
    });
  }
  expect((await w.checked(w.id)).errors).toEqual([]);
  await ok(await w.submit(w.id));
});

it('AC-OA-34 直调生成主体不依赖生产关口，原职位在目标部门只引用唯一匹配', async () => {
  const w = await fixture('plan-direct');
  const source = await w.position(w.sub, '直调匹配');
  const target = await w.position(w.b, '直调匹配');
  await ok(await w.addItem(w.id, stop(w.src)), 201);
  const record = await w.record({ positionId: source.id });
  const ctx = w.jobContext();
  const gate = transferGate({ clock: w.clock, authorize: w.authorize }, ctx);
  await w.inTenant(async (tx) => {
    const view = (await loadAdjustment(tx, w.tenantId, w.id, true))!;
    const world = await loadWorld(tx, w.tenantId, view);
    const row = world.items.find((r) => r.targetOrgId === w.src)!;
    const ids = await orgSubtreeAt(tx, w.tenantId, [w.src], w.date);
    expect((await store.countDepartmentPartTimes(tx, w.tenantId, ids, w.date)).get(w.sub)).toBe(1);
    await generate(tx, ctx, world, gate, { ...row, transferToOrgId: w.b }, ids, FORM_ID);
  });
  expect(await w.parts()).toMatchObject([{ partTimeRecordId: record, positionId: target.id, positionItemId: null }]);
});

it('AC-OA-34 生效日后才开始整单拒绝，无明细披露', async () => {
  const w = await fixture('plan-future');
  await w.record();
  const future = await w.record({ startDate: addDays(w.date, 1) });
  openPlan();
  const before = await w.planState();
  const res = await w.addStop();
  await expectError(res, 409, 'CONFLICT', blocked);
  await w.expectNoDisclosure(res, [future, w.employeeId, w.sub]);
  expect(await w.planState()).toEqual(before);
});

it('AC-OA-34 员工、原部门或目标部门越权同不存在，字段写权先于同名歧义', async () => {
  const w = await fixture('plan-scope');
  await allowDuplicateNames(w);
  const p = await w.position(w.sub, '同名');
  const first = await w.position(w.b, '同名');
  const second = await w.position(w.b, '同名');
  const other = await w.hireIn(w.b);
  await w.record({ departmentId: w.src }, other);
  await w.record({ positionId: p.id });
  const missing = await w.part('DELETE', randomUUID());
  await expectError(missing, 404, 'NOT_FOUND');
  const bytes = await missing.text();
  const before = await w.planState();
  openPlan();
  for (const scope of [orgScope(w.b, w.src, w.sub), orgScope(w.a, w.b, w.src), orgScope(w.a, w.src, w.sub)]) {
    w.access.employment = scope;
    const res = await w.addStop();
    expect([res.status, await res.text()]).toEqual([404, bytes]);
  }
  w.access.employment = ALL;
  for (const field of ['partTimeItems.employeeId', 'endDate', 'positionId']) {
    w.access.deniedFields.add(field);
    await expectError(await w.addStop(), 403, 'FORBIDDEN');
    w.access.deniedFields.clear();
  }
  const conflict = await w.addStop();
  await expectError(conflict, 409, 'CONFLICT', 'ORG_ADJUSTMENT_TRANSFER_POSITION_UNMATCHED');
  await w.expectNoDisclosure(conflict, [first.id, second.id, p.id]);
  expect(await w.planState()).toEqual(before);
});

it.each([2, 3])('AC-OA-34 与本单手写操作 %i 重复整单回滚，范围外先返回 404', async (operation) => {
  const w = await fixture('plan-duplicate');
  const partTimeRecordId = await w.record();
  await ok(
    await w.part('POST', '', {
      operation,
      employeeId: w.employeeId,
      partTimeRecordId,
      ...(operation === 3 && { departmentId: w.b }),
    }),
    201,
  );
  const before = await w.planState();
  openPlan();
  w.access.employment = EMPTY_SCOPE;
  await expectError(await w.addStop(), 404, 'NOT_FOUND');
  w.access.employment = ALL;
  await expectError(await w.addStop(), 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_DUPLICATE');
  expect(await w.planState()).toEqual(before);
});

it.each([499, 500])('AC-OA-34 手写 %i 条加一条生成，按合计判上限', async (count) => {
  const w = await fixture('plan-limit');
  await w.record();
  const template = newPartTimeItem(
    w.tenantId,
    w.view,
    [],
    {
      operation: 1,
      employeeId: w.employeeId,
      departmentId: w.b,
    },
    null,
  );
  await w.inTenant(async (tx) => {
    await tx
      .insert(orgAdjustmentPartTimeItems)
      .values(Array.from({ length: count }, (_, i) => ({ ...template, seq: i + 1, id: randomUUID() })));
  });
  openPlan();
  w.access.employment = EMPTY_SCOPE;
  await expectError(await w.addStop(), 404, 'NOT_FOUND');
  w.access.employment = ALL;
  const res = await w.addStop();
  if (count === 499) {
    await ok(res, 201);
    expect((await w.parts()).at(-1)).toMatchObject({ seq: 500, generatedByItemId: await lead(w) });
  } else {
    await expectError(res, 413, 'PAYLOAD_TOO_LARGE', 'ORG_ADJUSTMENT_LIMIT_EXCEEDED');
    expect((await bodyOf(res)).error?.details).toMatchObject({ section: 'partTime', count: 501, limit: 500 });
    expect(await w.rows(w.id)).toEqual([]);
    expect(await w.parts()).toHaveLength(500);
  }
});
it('AC-OA-34 改到本单新增部门、取消、重选、删停用行，先删兼职再删复制，逐次审计', async () => {
  const w = await fixture('plan-cascade');
  const other = (await w.item(w.id, newOrg(w.b))).items[0]!.id;
  const p = await w.position(w.sub, '复制随目标');
  const record = await w.record({ positionId: p.id });
  openPlan();
  await ok(await w.addStop(), 201);
  const owner = await lead(w);
  const ids: string[] = [];
  const verify = async (org: string | null, item: string | null) => {
    const copies = (await w.positionRows()).filter((r) => r.adjust_type === 4);
    expect(copies).toHaveLength(1);
    const rows = await w.parts();
    expect(rows).toMatchObject([
      {
        generatedByItemId: owner,
        partTimeRecordId: record,
        departmentId: org,
        departmentItemId: item,
        positionItemId: copies[0]!.id,
        positionId: null,
      },
    ]);
    ids.push(rows[0]!.id);
    expect((await w.checked(w.id)).errors).toEqual([]);
  };
  await verify(w.b, null);
  await ok(await w.patchItem(w.id, owner, { transferTo: { itemId: other } }));
  await verify(null, other);
  await ok(await w.patchItem(w.id, owner, { transferTo: null, batchTransfer: false }));
  expect(await w.parts()).toEqual([]);
  expect(await w.positionRows()).toEqual([]);
  await ok(await w.patchItem(w.id, owner, { transferTo: { itemId: other } }));
  await verify(null, other);
  await ok(await w.deleteItem(w.id, owner));
  expect(await w.parts()).toEqual([]);
  expect(await w.positionRows()).toEqual([]);
  await ok(await w.deleteItem(w.id, other));
  expect(new Set(ids).size).toBe(3);
  for (const id of ids) {
    const events = await w.inTenant(async (tx) =>
      resultRows<{ action: string }>(
        await tx.execute(sql`SELECT action FROM audit_events WHERE object_id=${id} ORDER BY action`),
      ),
    );
    expect(events.map((e) => e.action)).toEqual(['org-adjustment.item.create', 'org-adjustment.item.delete']);
  }
});

// 独立造出生成行，保证单行保护在没有生成算法的基线上也能被验证。
async function seeded() {
  const w = await fixture('plan-protect');
  await ok(await w.addStop(), 201);
  const owner = await lead(w);
  const partTimeRecordId = await w.record();
  const { employeeId, tenantId, date } = w;
  const row = await w.inTenant(async (tx) => {
    const source = (await readPartTimeSource(tx, tenantId, employeeId, partTimeRecordId, date))!;
    const item = newPartTimeItem(
      tenantId,
      w.view,
      [],
      {
        operation: 3,
        employeeId,
        partTimeRecordId,
        departmentId: w.b,
      },
      { ...source.base!, source },
    );
    const value = { ...item, generatedByItemId: owner };
    await tx.insert(orgAdjustmentPartTimeItems).values(value);
    return value;
  });
  return { w, row, partTimeRecordId };
}

it.each(['patch', 'delete', 'rebase'])('AC-OA-34 生成行单独 %s，隐藏同不存在，可见报 409', async (op) => {
  const { w, row } = await seeded();
  const attempt = (id: string) =>
    op === 'rebase'
      ? w.rebaseItem(w.id, id, undefined, 'partTime')
      : op === 'patch'
        ? w.part('PATCH', id, { departmentId: w.a })
        : w.part('DELETE', id);
  const before = await w.planState();
  const missing = await attempt(randomUUID());
  await expectError(missing, 404, 'NOT_FOUND');
  w.access.employment = EMPTY_SCOPE;
  const hidden = await attempt(row.id);
  expect([hidden.status, await hidden.text()]).toEqual([404, await missing.text()]);
  w.access.employment = ALL;
  await expectError(await attempt(row.id), 409, 'CONFLICT', generated);
  w.access.deniedButtons.add(PART_TIME_BUTTONS.edit);
  await expectError(await attempt(row.id), 409, 'CONFLICT', generated);
  expect(await w.planState()).toEqual(before);
});

it('AC-OA-34 整单刷新不替换生成行的过期基线', async () => {
  const { w, row, partTimeRecordId } = await seeded();
  await w.bump(partTimeRecordId);
  await ok(await w.rebaseAll(w.id));
  expect(await w.parts()).toEqual([row]);
});

async function replay(w: World, remove: boolean) {
  const key = randomUUID();
  const path = `${BASE}/${w.id}/org-items${remove ? `/${await lead(w)}` : ''}`;
  const opts = { idempotencyKey: key, ifMatch: await w.revisionOf(w.id), body: remove ? undefined : w.stopBody() };
  const send = (idempotencyKey = key) => w.call(remove ? 'DELETE' : 'POST', path, { ...opts, idempotencyKey });
  const first = await ok(await send(), remove ? 200 : 201);
  const visible = await first.json();
  const saved = await w.inTenant(
    async (tx) =>
      resultRows<{ basis: Record<string, unknown> }>(
        await tx.execute(sql`SELECT response_body->'generated' AS basis FROM command_ledger WHERE command_id=${key}`),
      )[0]!.basis,
  );
  const group = remove ? 'removedPartTimes' : 'createdPartTimes';
  expect(saved[group]).toHaveLength(1);
  const summary = await ok(await w.call('GET', `/api/tenant/commands/${key}/result`));
  const before = await w.planState();
  const second = await ok(await send(), first.status);
  expect(await second.json()).toEqual(visible);
  for (const text of [JSON.stringify(visible), await summary.text()]) {
    expect(text).not.toMatch(/generated|createdPartTimes|removedPartTimes|baseDepartmentId|partTimeRecordId/);
    expect(text).not.toContain(w.employeeId);
  }
  w.access.org = only(w.a, w.b, w.src);
  await expectError(await send(), 404, 'NOT_FOUND');
  w.access.org = ALL;
  w.access.employment = EMPTY_SCOPE;
  await expectError(await send(), 404, 'NOT_FOUND');
  w.access.employment = ALL;
  w.access.deniedFields.add('partTimeItems.endDate');
  await expectError(await send(), 403, 'FORBIDDEN');
  w.access.deniedFields.clear();
  expect(await w.planState()).toEqual(before);
  return send;
}

it('AC-OA-34 创建、删除与删除后的旧键重放都按首次两组依据验现权，响应不含依据，不要求手写按钮', async () => {
  const w = await fixture('plan-replay');
  await w.record();
  openPlan();
  for (const button of ['EditAdjustOrgDetailBtn', PART_TIME_BUTTONS.direct, PART_TIME_BUTTONS.edit])
    w.access.deniedButtons.add(button);
  const create = await replay(w, false);
  await replay(w, true);
  expect(await w.parts()).toEqual([]);
  w.access.employment = EMPTY_SCOPE;
  await expectError(await create(), 404, 'NOT_FOUND');
  w.access.employment = ALL;
  await ok(await create(), 201);
  expect(await w.parts()).toEqual([]);
});

it('AC-OA-34 旧台账没有两组兼职依据，仍重放首次结果', async () => {
  const w = await fixture('plan-legacy');
  const key = randomUUID();
  const old = randomUUID();
  const send = (idempotencyKey: string) =>
    w.call('POST', `${BASE}/${w.id}/org-items`, {
      body: w.stopBody(),
      ifMatch: w.view.revision,
      idempotencyKey,
    });
  const first = await ok(await send(key), 201);
  await w.inTenant((tx) =>
    tx.execute(sql`
    INSERT INTO command_ledger (tenant_id, command_id, request_hash, response_status, response_body)
    SELECT tenant_id, ${old}, request_hash, response_status,
      response_body #- '{generated,createdPartTimes}' #- '{generated,removedPartTimes}'
    FROM command_ledger WHERE command_id=${key}`),
  );
  expect(await (await ok(await send(old), 201)).json()).toEqual(await first.json());
});

it.each(['新增', '版本', '同名', '缺行', '落点'])('AC-OA-34 复核发现%s变化，提交 409 并提示重新生成', async (what) => {
  const w = await fixture('plan-stale');
  const pos = await w.position(w.src, '复核职位');
  const record = await w.record({ departmentId: w.src, positionId: pos.id });
  const matched = what === '落点' ? await w.position(w.b, '复核职位') : null;
  openPlan();
  await ok(await w.addStop(), 201);
  expect((await w.checked(w.id)).errors).toEqual([]);
  if (what === '新增') await w.record();
  if (what === '版本') await w.bump(record);
  if (what === '同名') await w.position(w.b, '复核职位');
  if (what === '缺行')
    await w.inTenant((tx) => tx.execute(sql`DELETE FROM org_adjustment_part_time_items WHERE adjustment_id=${w.id}`));
  if (matched) await w.editPosition(matched.id, { name: '已改名' });
  const result = await w.checked(w.id);
  expect(result.errors).toContainEqual(
    expect.objectContaining({ reason: stale, message: expect.stringContaining('重新生成') }),
  );
  await expectError(await w.submit(w.id), 409, 'CONFLICT', stale);
});

it('AC-OA-34 审批编辑改期以改后日期核集合和目标职位，拒绝后仍按原日复核', async () => {
  const w = await fixture('plan-approval-date');
  const pos = await w.position(w.src, '改期职位');
  await w.record({ departmentId: w.src, positionId: pos.id, startDate: w.date });
  const next = addDays(w.date, 1);
  await w.job('positions', { name: '改期职位', orgId: w.b, postId: w.post.id, startDate: next });
  openPlan();
  await ok(await w.addStop(), 201);
  await w.submitted(w.id);
  const [part] = await w.parts();
  const edit = (itemId: string) =>
    w.act(w.id, w.hrbp, 'edit', {
      fields: { 'partTimeItems.departmentId': [{ itemId, value: w.a }] },
    });
  const missing = await edit(randomUUID());
  const protectedRow = await edit(part!.id);
  expect([protectedRow.status, await protectedRow.text()]).toEqual([missing.status, await missing.text()]);
  expect(protectedRow.status).toBeGreaterThanOrEqual(400);
  for (const effectiveDate of [next, addDays(w.date, -1)]) {
    const res = await w.act(w.id, w.hrbp, 'edit', { fields: { effectiveDate } });
    await expectError(res, 409, 'CONFLICT');
    expect((await w.stored(w.id))!.effective_date).toBe(w.date);
  }
  await w.acted(w.id, w.hrbp, 'approve');
  await w.record();
  await expectError(await w.act(w.id, w.head, 'approve'), 409, 'CONFLICT');
});

it('AC-OA-34 生产关口保留，整支含兼职时新建、修改、提交均 409；不转移则不生成', async () => {
  const w = await fixture('plan-production');
  await w.record();
  await expectError(await w.addStop(), 409, 'CONFLICT', blocked);
  await ok(await w.addItem(w.id, stop(w.src)), 201);
  const patch = { transferTo: { orgId: w.b } };
  await expectError(await w.patchItem(w.id, await lead(w), patch), 409, 'CONFLICT', blocked);
  expect(await w.parts()).toEqual([]);
  const saved = await fixture('plan-production-submit');
  await ok(await saved.addStop(), 201);
  await saved.record();
  await expectError(await saved.submit(saved.id), 409, 'CONFLICT', blocked);
  expect(await saved.parts()).toEqual([]);
});
