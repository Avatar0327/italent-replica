/** BE-11e2 片 4，DEC-1597。仅在集成用例替换生产关口，取数、判权、落点、台账都走产品代码。 */
import { randomUUID } from 'node:crypto';
import { orgAdjustmentPartTimeItems, sql, type Tx } from '@italent/db';
import { addDays, MODULE_OBJECTS, PART_TIME_BUTTONS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { afterEach, expect, it, vi } from 'vitest';
import { EMPLOYMENT_OBJECT } from '../../apps/api/src/modules/employment/context.js';
import * as partTimeItems from '../../apps/api/src/modules/org-adjustment/part-time-items.js';
import * as validation from '../../apps/api/src/modules/employment/part-time/validation.js';
import * as service from '../../apps/api/src/modules/org-adjustment/service.js';
import * as permissions from '../../apps/api/src/modules/permission/module-access.js';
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
const openPlan = () => vi.spyOn(partTimeItems, 'blocksDeactivation').mockReturnValue(false);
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
const orgScope = (personIds: string[], ...orgIds: string[]) => ({
  ...EMPTY_SCOPE,
  hasDataPermission: true,
  terms: [{ dimension: 'organization' as const, orgIds, personIds }],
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
    const parts = await partTimeItems.partTimeSources(tx, w.tenantId, { orgIds: ids }, w.date);
    await generate(tx, ctx, world, gate, { ...row, transferToOrgId: w.b }, { ids, parts }, FORM_ID);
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

it.each(['员工', '原部门', '目标部门'] as const)('AC-OA-34 %s越权同不存在，字段写权先于同名歧义', async (denied) => {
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
  const both = [w.employeeId, other];
  const scopes = {
    员工: orgScope([other], w.a, w.b, w.src, w.sub),
    原部门: orgScope(both, w.a, w.b, w.src),
    目标部门: orgScope(both, w.a, w.src, w.sub),
  };
  w.access.employment = scopes[denied];
  const res = await w.addStop();
  expect([res.status, await res.text()]).toEqual([404, bytes]);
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

// DEC-1601① 生产关口只以生成所用的记录集合为准。
it('AC-OA-34 P2-1 计数为零但整支有当日兼职，生产关口仍拒绝且不落行', async () => {
  const w = await fixture('gate-snapshot');
  await w.record({ startDate: w.date });
  const before = await snapshot(w);
  vi.spyOn(store, 'countDepartmentPartTimes').mockResolvedValue(new Map());
  const res = await w.addStop();
  await expectError(res, 409, 'CONFLICT', blocked);
  expect((await bodyOf(res)).error?.message).toBe('整支含编制或兼职记录的停用转移暂不开放');
  expect(await snapshot(w)).toEqual(before);
});

it('AC-OA-34 P2-1 生产路径遇未来兼职先于任职授权拒绝，提交仍走关口', async () => {
  const w = await fixture('gate-future');
  await w.record({ startDate: addDays(w.date, 1) });
  w.access.employment = EMPTY_SCOPE;
  await expectError(await w.addStop(), 409, 'CONFLICT', blocked);
  const saved = await fixture('gate-submit');
  await ok(await saved.addStop(), 201);
  await saved.record({ startDate: addDays(saved.date, 1) });
  await expectError(await saved.submit(saved.id), 409, 'CONFLICT', blocked);
});

async function snapshot(w: World) {
  return {
    ...(await w.planState()),
    head: await w.stored(w.id),
    orgs: await w.rows(w.id),
    positions: await w.positionRows(),
    transfers: await w.transfers(),
  };
}

it.each(['新建', '改目标', '删除'])('AC-OA-34 P2-2 %s，逐条可达性先于任职新增权', async (action) => {
  const w = await fixture('plan-access');
  const first = await w.record();
  const other = await w.hireIn(w.b);
  const second = await w.record({ departmentId: w.src }, other);
  openPlan();
  if (action !== '新建') await ok(await w.addStop(), 201);
  const attempt = async () => {
    if (action === '新建') return w.addStop();
    const owner = await lead(w);
    if (action === '删除') return w.deleteItem(w.id, owner);
    return w.patchItem(w.id, owner, { transferTo: { orgId: w.a } });
  };
  const before = await snapshot(w);
  const missing = await w.part('DELETE', randomUUID());
  await expectError(missing, 404, 'NOT_FOUND');
  const bytes = await missing.text();
  w.access.deniedOps = new Set([`object.create@${EMPLOYMENT_OBJECT}`]);
  await expectError(await attempt(), 403, 'FORBIDDEN');
  // 源记录按 id 排序，先让第一条可达、第二条不可达，再撤掉所有员工。
  for (const people of [[first < second ? w.employeeId : other], []]) {
    w.access.employment = orgScope(people, w.a, w.b, w.src, w.sub);
    const hidden = await attempt();
    expect([hidden.status, await hidden.text()]).toEqual([404, bytes]);
  }
  expect(await snapshot(w)).toEqual(before);
});

it.each(['PATCH', 'DELETE', '刷新'])('AC-OA-34 P2-4 占键 %s，隐藏的生成行同陌生行', async (method) => {
  const { w, row } = await seeded();
  const key = randomUUID();
  const ifMatch = await w.revisionOf(w.id);
  await ok(await w.call('POST', `${BASE}/${w.id}/org-items`, { idempotencyKey: key, ifMatch, body: newOrg(w.b) }), 201);
  const api = tenantApi(w.db, {
    clock: w.clock,
    authorize: w.authorize,
    routePolicies: [ORG_ADJUSTMENT_PART_TIME_POLICIES],
    tenantRoutes: [registerPartTimeRoutes],
  });
  const options = { idempotencyKey: key, ifMatch: await w.revisionOf(w.id) };
  const send = (id: string) =>
    method === '刷新'
      ? w.call('POST', `${BASE}/${w.id}/items/partTime/${id}/rebase`, { ...options, body: {} })
      : api.request(method, `${BASE}/${w.id}/part-time-items/${id}`, {
          ...options,
          tenant: w.tenantId,
          user: w.hr.id,
          body: method === 'PATCH' ? { departmentId: w.a } : undefined,
        });
  const before = await snapshot(w);
  await expectError(await send(row.id), 409, 'IDEMPOTENCY_CONFLICT');
  w.access.org = only(w.a, w.b, w.src);
  w.access.employment = ALL;
  const missing = await send(randomUUID());
  const actual = await send(row.id);
  if (method !== '刷新') await expectError(missing, 404, 'NOT_FOUND');
  expect([actual.status, await actual.text()]).toEqual([missing.status, await missing.text()]);
  expect(await snapshot(w)).toEqual(before);
});

async function referenced(kind: string) {
  const w = await fixture('plan-referenced');
  const source = await w.position(w.src, '手写引用');
  const incumbent = await w.hireIn(w.src, source.id);
  await ok(await w.addStop(), 201);
  const copy = (await w.positionRows()).find((row) => row.adjust_type === 4)!.id;
  const employeeId = w.employeeId;
  if (kind === '兼职') {
    await ok(await w.part('POST', '', { operation: 1, employeeId, departmentId: w.b, positionItemId: copy }), 201);
  } else {
    const body = w.transferBody(employeeId, { orgId: w.b }, { positionItemId: copy });
    await ok(await w.addTransfer(w.id, body), 201);
  }
  const row = (await w.transfers()).find((item) => item.employee_id === incumbent)!;
  expect(row.position_item_id).toBe(copy);
  return { w, copy, row };
}

for (const kind of ['兼职', '调动']) {
  it.each(['改目标', '取消', '删除'])(`AC-OA-34 P2-6 手写${kind}引用复制职位时%s，解引用后成功`, async (action) => {
    const { w, copy } = await referenced(kind);
    const owner = await lead(w);
    const attempt = () => {
      if (action === '删除') return w.deleteItem(w.id, owner);
      const target = action === '取消' ? { transferTo: null, batchTransfer: false } : { transferTo: { orgId: w.a } };
      return w.patchItem(w.id, owner, target);
    };
    const before = await snapshot(w);
    const res = await attempt();
    await expectError(res, 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_REFERENCED');
    expect((await bodyOf(res)).error).toEqual({
      code: 'CONFLICT',
      message: '职位明细已被引用',
      details: { reason: 'ORG_ADJUSTMENT_ITEM_REFERENCED' },
    });
    expect(await snapshot(w)).toEqual(before);
    if (kind === '兼职') {
      await ok(await w.part('DELETE', before.rows[0]!.id));
    } else {
      const manual = before.transfers.find((item) => !item.generated_by_item_id)!;
      await ok(await w.deleteTransfer(w.id, manual.id));
    }
    await ok(await attempt());
    expect((await w.positionRows()).some((p) => p.id === copy)).toBe(false);
  });
}

it('AC-OA-34 P2-6 分批改目标保留手写兼职仍在使用的复制职位', async () => {
  const { w, copy, row } = await referenced('兼职');
  const before = await w.parts();
  await ok(await w.patchTransfer(w.id, row.id, { department: { orgId: w.a } }));
  expect((await w.transfers())[0]).toMatchObject({ department_id: w.a, id: row.id });
  expect((await w.positionRows()).find((p) => p.id === copy)).toMatchObject({ org_id: w.b });
  expect(await w.parts()).toEqual(before);
});

it('AC-OA-34 P2-7 生成后新增未来兼职，替换关口后按依据已变拒绝提交', async () => {
  const w = await fixture('plan-added-future');
  await w.record();
  openPlan();
  await ok(await w.addStop(), 201);
  expect((await w.checked(w.id)).errors).toEqual([]);
  await w.record({ startDate: addDays(w.date, 1) });
  const before = await snapshot(w);
  await expectError(await w.submit(w.id), 409, 'CONFLICT', stale);
  expect((await w.checked(w.id)).errors).toContainEqual(
    expect.objectContaining({ reason: stale, message: expect.stringContaining('重新生成') }),
  );
  expect(await snapshot(w)).toEqual(before);
});

// DEC-1607：先判整批兼职可达，再按主职原次序授权，最后判兼职写权。
type Action = '新建' | '改目标' | '删除';

async function mixedCommand(action: Action, emptyPlan = false) {
  openPlan();
  const w = await fixture('mixed-plan');
  if (emptyPlan) await ok(await w.addStop(), 201);
  const primary = await w.hireIn(w.src);
  await w.record();
  if (action !== '新建' && !emptyPlan) {
    await ok(await w.addStop(), 201);
    expect(await w.transfers()).toMatchObject([{ employee_id: primary }]);
    expect(await w.parts()).toMatchObject([{ employeeId: w.employeeId }]);
  }
  const { method, body } = {
    新建: { method: 'POST', body: w.stopBody() },
    改目标: { method: 'PATCH', body: { transferTo: { orgId: w.a } } },
    删除: { method: 'DELETE', body: undefined },
  }[action];
  const path = `${BASE}/${w.id}/org-items${action === '新建' ? '' : `/${await lead(w)}`}`;
  const key = randomUUID();
  const ifMatch = await w.revisionOf(w.id);
  const send = () => w.call(method, path, { body, idempotencyKey: key, ifMatch });
  // 主职来源同时带员工和部门，管理维度才会在部门可达时仍核对员工。
  const onlyEmployee = (employee: string) => ({
    ...EMPTY_SCOPE,
    hasDataPermission: true,
    terms: [{ dimension: 'management' as const, orgIds: [w.a, w.b, w.src, w.sub], personIds: [employee] }],
  });
  return { w, send, key, primaryOnly: onlyEmployee(primary), partOnly: onlyEmployee(w.employeeId) };
}

type MixedCommand = Awaited<ReturnType<typeof mixedCommand>>;

async function commandState({ w, key }: MixedCommand) {
  const history = await w.inTenant(async (tx) =>
    resultRows(
      await tx.execute(sql`
      SELECT (SELECT jsonb_agg(c) FROM command_ledger c WHERE command_id=${key}) receipt,
        (SELECT jsonb_agg(a ORDER BY id) FROM audit_events a WHERE object_type LIKE 'org-adjustment%') changes`),
    ),
  );
  return { history, plan: await snapshot(w) };
}

async function rejectMixed(command: MixedCommand, sameBody?: string) {
  const before = await commandState(command);
  const res = await command.send();
  await expectError(res, 404, 'NOT_FOUND');
  if (sameBody !== undefined) expect(await res.text()).toBe(sameBody);
  expect(await commandState(command)).toEqual(before);
}

/** 只读且可重复读的才是判权快照，其余一律按命令事务核。 */
async function isSnapshot(tx: Tx) {
  const [row] = resultRows<{ readonly: string; isolation: string }>(
    await tx.execute(sql`SELECT current_setting('transaction_read_only') AS readonly,
      current_setting('transaction_isolation') AS isolation`),
  );
  return row!.readonly === 'on' && row!.isolation === 'repeatable read';
}

for (const action of ['新建', '改目标', '删除'] as const) {
  it(`AC-OA-34 DEC-1607 ${action}，兼职员工不可达且无任职新增权，回执同陌生明细`, async () => {
    // 改目标时由空计划首次生成混合行，避免旧行的可达性替新行挡住请求。
    const cmd = await mixedCommand(action, action === '改目标');
    const { w } = cmd;
    w.access.employment = cmd.primaryOnly;
    w.access.deniedOps = new Set([`object.create@${EMPLOYMENT_OBJECT}`]);
    const missing = await w.part('DELETE', randomUUID());
    await expectError(missing, 404, 'NOT_FOUND');
    await rejectMixed(cmd, await missing.text());
  });

  it(`AC-OA-34 DEC-1607 ${action}，主职员工不可达先于兼职任职更新权`, async () => {
    const cmd = await mixedCommand(action);
    cmd.w.access.employment = cmd.partOnly;
    cmd.w.access.deniedOps = new Set([`object.update@${EMPLOYMENT_OBJECT}`]);
    await rejectMixed(cmd);
  });

  it(`AC-OA-34 DEC-1607 ${action}后同键重放，主职员工不可达先于兼职写权`, async () => {
    const cmd = await mixedCommand(action);
    await ok(await cmd.send(), action === '新建' ? 201 : 200);
    cmd.w.access.employment = cmd.partOnly;
    cmd.w.access.deniedFields.add('partTimeItems.endDate');
    await rejectMixed(cmd);
  });

  // F-800：每次发送先开一个只读快照判权，再进命令事务；事务是哪一种只看库里的实际状态。
  it(`AC-OA-34 DEC-1607 ${action}及重放，快照与命令事务各只解析一次任职范围，命令事务在锁单之后`, async () => {
    const cmd = await mixedCommand(action);
    // 见到的事务 → 是不是判权快照
    const seen = new Map<Tx, boolean>();
    const locked = new Set<Tx>();
    const reads: { tx: Tx; locked: boolean }[] = [];
    const load = service.loadAdjustment;
    const resolve = permissions.resolveModuleScopeInTransaction;
    vi.spyOn(service, 'loadAdjustment').mockImplementation(async (...args) => {
      const view = await load(...args);
      if (args[3] && view?.id === cmd.w.id) locked.add(args[0]);
      seen.set(args[0], await isSnapshot(args[0]));
      return view;
    });
    // 这里只记录，发送后再断言：在被测代码里抛错会变成 500，看不出是哪一条不成立。
    vi.spyOn(permissions, 'resolveModuleScopeInTransaction').mockImplementation(async (...args) => {
      if (args[3] === EMPLOYMENT_OBJECT) {
        reads.push({ tx: args[2], locked: locked.has(args[2]) });
        seen.set(args[2], await isSnapshot(args[2]));
      }
      return resolve(...args);
    });
    for (const [sent, total] of [
      [1, 2],
      [2, 4],
    ] as const) {
      await ok(await cmd.send(), action === '新建' ? 201 : 200);
      const judged = reads.filter((read) => seen.get(read.tx));
      const commands = reads.filter((read) => !seen.get(read.tx));
      expect(commands.map((read) => read.locked)).toEqual(Array(sent).fill(true));
      expect(new Set(commands.map((read) => read.tx)).size).toBe(sent);
      expect(judged).toHaveLength(sent);
      expect(new Set(judged.map((read) => read.tx)).size).toBe(sent);
      expect(reads).toHaveLength(total);
      // 只读过申请单、没解析任职范围的事务也算在内：每次发送恰好一个快照、一个命令事务。
      expect([...seen.values()].filter(Boolean)).toHaveLength(sent);
      expect(seen.size).toBe(total);
    }
  });
}

it('AC-OA-34 DEC-1607 仅有可达主职，缺任职新增权仍回 403', async () => {
  const w = await fixture('mixed-main-only');
  await w.hireIn(w.src);
  const before = await snapshot(w);
  w.access.deniedOps = new Set([`object.create@${EMPLOYMENT_OBJECT}`]);
  await expectError(await w.addStop(), 403, 'FORBIDDEN');
  expect(await snapshot(w)).toEqual(before);
});

function switchAfterPart(change: (tx: Tx) => Promise<void>) {
  const check = validation.requirePartTimeRecordScope;
  let changed = false;
  vi.spyOn(validation, 'requirePartTimeRecordScope').mockImplementation(async (...args) => {
    await check(...args);
    if (!changed) {
      await change(args[0]);
      changed = true;
    }
  });
  return () => changed;
}

it('AC-OA-34 DEC-1607 删除，兼职检查后换为仅主职范围，两份互斥范围不能拼接', async () => {
  const cmd = await mixedCommand('删除');
  for (const fixed of [cmd.primaryOnly, cmd.partOnly]) {
    cmd.w.access.employment = fixed;
    await rejectMixed(cmd);
  }
  const changed = switchAfterPart(async () => {
    cmd.w.access.employment = cmd.primaryOnly;
  });
  await rejectMixed(cmd);
  expect(changed()).toBe(true);
});

it.skipIf(!process.env.TEST_DATABASE_URL)('AC-OA-34 DEC-1607 PG16 双连接，兼职检查后提交换权仍不得删除', async () => {
  const cmd = await mixedCommand('删除');
  const { w } = cmd;
  const pid = async (tx: Tx) => resultRows<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() pid`))[0]!.pid;
  const read = async (tx: Tx) => {
    const rows = resultRows(
      await tx.execute(sql`
      SELECT revision FROM permission_user_app_scopes WHERE user_id=${w.hr.id} AND app_code='BE11e2P4'`),
    );
    return rows.length ? cmd.primaryOnly : cmd.partOnly;
  };
  permissions.registerScopeProvider(w.authorize, {
    authorize: async () => true,
    fields: async (_tenant, _user, code) =>
      new Set(
        Object.values(MODULE_OBJECTS)
          .find((obj) => obj.code === code)
          ?.fields.map((field) => field.code) ?? [],
      ),
    scope: async (q, tx) => {
      if (q.objectCode !== EMPLOYMENT_OBJECT) return ALL;
      return tx ? read(tx) : w.inTenant(read);
    },
  });
  expect(await w.inTenant(read)).toBe(cmd.partOnly);
  // 明确等到原兼职检查通过，再由另一连接提交范围版本，提交完成才放行删除事务。
  const changed = switchAfterPart(async (reader) => {
    const original = await pid(reader);
    await w.inTenant(async (writer) => {
      expect(await pid(writer)).not.toBe(original);
      await writer.execute(sql`INSERT INTO permission_user_app_scopes (tenant_id,user_id,app_code)
        VALUES (${w.tenantId},${w.hr.id},'BE11e2P4')`);
    });
  });
  await rejectMixed(cmd);
  expect(changed()).toBe(true);
  expect(await w.inTenant(read)).toBe(cmd.primaryOnly);
});
