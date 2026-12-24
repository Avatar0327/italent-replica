/** AC-OA-08 / 42：单行与整单刷新，生产不挂载路由 22～24。 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { addDays, PART_TIME_BUTTONS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { bumpPartTimeRevision } from '../../apps/api/src/modules/employment/part-time/store.js';
import { partTimeNotFound } from '../../apps/api/src/modules/employment/part-time/read.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { ALL, BASE, only } from './AC-OA-head-support.js';
import { rename } from './AC-OA-items-support.js';
import { ptCrudWorld, type PtCrudWorld } from './AC-OA-pt-crud-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const missing = '{"error":{"code":"NOT_FOUND","message":"组织调整明细不存在"}}';
const mutate = (w: PtCrudWorld, id: string) =>
  w.inTenant((tx) =>
    bumpPartTimeRevision(tx, { tenantId: w.tenant.id }, { id, employeeId: w.employeeId, revision: 1 }),
  );

async function setup() {
  const w = await ptCrudWorld(testDb().db, 'pt-rebase');
  const id = await w.draft();
  const employeeId = w.employeeId;
  const end = await w.added(id, { operation: 2, employeeId, partTimeRecordId: await w.record(w.a) });
  const move = await w.added(id, {
    operation: 3,
    employeeId,
    partTimeRecordId: await w.record(w.b),
    departmentId: await w.org('合成原目标', w.a),
  });
  for (const row of [end, move]) await mutate(w, row.partTimeRecordId!);
  const stale = async () =>
    (await w.checked(id)).errors.filter((e) => e.reason === 'ORG_ADJUSTMENT_BASELINE_CHANGED').map((e) => e.itemId);
  expect(await stale()).toEqual([end.id, move.id]);
  return { w, id, end, move, stale };
}

it('AC-OA-08 单行只刷新对应基线，审计不含业务值，新增行照新增组织行处理，生产写入口仍为 404', async () => {
  const { w, id, end, move, stale } = await setup();
  const add = await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId: w.a });
  for (const row of [end, move, add]) {
    const before = await w.state(id);
    const res = await w.rebaseItem(id, row.id, before.revision, 'partTime');
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ revision: before.revision + 1, items: [{ id: row.id }] });
    expect(await stale()).toEqual(row === end ? [move.id] : []);
    const base = row === add ? null : 2;
    expect((await w.rows(id)).find((r) => r.id === row.id)?.baseRecordRevision).toBe(base);
    const audits = await w.inTenant(async (tx) =>
      resultRows(
        await tx.execute(sql`
      SELECT before, after FROM audit_events WHERE object_id=${row.id} AND action='org-adjustment.rebase'`),
      ),
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ after: { baseRecordRevision: base } });
    for (const value of [w.employeeId, '兼职员工', w.a, w.b]) expect(JSON.stringify(audits)).not.toContain(value);
  }
  const path = `${BASE}/${id}/part-time-items`;
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    const res = await w.call(method, method === 'POST' ? path : `${path}/${add.id}`, { ifMatch: 1, body: {} });
    expect(res.status).toBe(404);
  }
});

it('AC-OA-08 原兼职已结束：单行拒绝，整单同提交拒绝，无写入', async () => {
  const { w, id, move } = await setup();
  const end = addDays(w.head().effectiveDate, -2);
  await w.inTenant((tx) =>
    tx.execute(sql`INSERT INTO employment_part_time_terms
    (tenant_id,employee_id,record_id,term_no,end_date,source,command_id)
    VALUES (${w.tenant.id},${w.employeeId},${move.partTimeRecordId},2,${end},'edit',${randomUUID()})`),
  );
  const before = await w.state(id);
  const res = await w.rebaseItem(id, move.id, before.revision, 'partTime');
  const { code, message, details } = partTimeNotFound();
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: { code, message, details } });
  for (const action of ['rebase', 'submit']) {
    const denied = await w.call('POST', `${BASE}/${id}/${action}`, { ifMatch: before.revision, body: {} });
    expect([denied.status, await denied.text()]).toEqual([404, missing]);
  }
  expect(await w.state(id)).toEqual(before);
});

it('AC-OA-42 整单有隐藏行时组织与兼职均不写，单行隐藏与陌生 ID 逐字相同，恢复后整单只加一次', async () => {
  const { w, id, stale, move } = await setup();
  await w.item(id, rename(w.a));
  await w.touchOrg(w.a);
  const before = await w.state(id);
  const single = (itemId: string) => w.rebaseItem(id, itemId, before.revision, 'partTime');
  const unknown = await single(randomUUID());
  expect([unknown.status, await unknown.text()]).toEqual([404, missing]);
  w.access.org = only(w.a, w.subject);
  for (const res of [await single(move.id), await w.rebaseAll(id)]) {
    expect([res.status, await res.text()]).toEqual([404, missing]);
  }
  w.access.org = ALL;
  expect(await w.state(id)).toEqual(before);
  expect(await stale()).toHaveLength(3);
  const res = await w.rebaseAll(id);
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await res.json()).toMatchObject({ revision: before.revision + 1 });
  expect(await stale()).toEqual([]);
  expect((await w.rows(id)).map((r) => r.baseRecordRevision)).toEqual([2, 2]);
});

it.each(['单行', '整单'])('DEC-1204 %s刷新同键在改绑和删行后按首次记录复核，不重复写', async (kind) => {
  const { w, id, move } = await setup();
  const path = kind === '单行' ? `/items/partTime/${move.id}/rebase` : '/rebase';
  const options = { ifMatch: (await w.state(id)).revision, idempotencyKey: randomUUID(), body: {} };
  const replay = () => w.call('POST', `${BASE}/${id}${path}`, options);
  const first = await replay();
  expect(first.status, await first.clone().text()).toBe(200);
  const body = await first.json();
  expect(body).not.toHaveProperty('partTime');
  expect((await w.apply(id, 'patch', { departmentId: w.b }, move.id)).status).toBe(200);
  w.access.org = only(w.a, w.b, w.subject);
  expect((await replay()).status).toBe(404);
  w.access.org = ALL;
  for (const row of await w.rows(id)) expect((await w.apply(id, 'delete', {}, row.id)).status).toBe(200);
  const before = await w.state(id);
  w.access.deniedButtons.add(PART_TIME_BUTTONS.direct);
  expect((await replay()).status).toBe(403);
  w.access.deniedButtons.clear();
  w.access.org = only(w.a, w.subject);
  expect((await replay()).status).toBe(404);
  w.access.org = ALL;
  w.access.employment = EMPTY_SCOPE;
  expect((await replay()).status).toBe(404);
  w.access.employment = ALL;
  expect(await (await replay()).json()).toEqual(body);
  expect(await w.state(id)).toEqual(before);
});
