/** BE-11e2-1d，R2-T08 §6.3、§9.3 路由 22～24。仅由测试应用装配。 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { orgAdjustmentPositionItems } from '@italent/db';
import { addDays } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { editPartTime } from '../../apps/api/src/modules/employment/part-time/service.js';
import { ORG_ADJUSTMENT_PART_TIME_POLICIES } from '../../apps/api/src/modules/org-adjustment/policy.js';
import { ALL, BASE, expectError, only, onlyPeople } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { ptCrudWorld } from './AC-OA-pt-crud-support.js';
import { tenantApi, type RequestOptions } from './support/tenant-api.js';

const testDb = useTestDb();

// 基线没有路由文件时走原应用，让红测落在 HTTP 状态与响应断言上。模块存在时装配失败必须直接报错。
async function routes() {
  if (!existsSync(new URL('../../apps/api/src/modules/org-adjustment/part-time-routes.ts', import.meta.url))) return {};
  const { registerPartTimeRoutes } = await import('../../apps/api/src/modules/org-adjustment/part-time-routes.js');
  const { ORG_ADJUSTMENT_PART_TIME_POLICIES } = await import('../../apps/api/src/modules/org-adjustment/policy.js');
  return { routePolicies: [ORG_ADJUSTMENT_PART_TIME_POLICIES], tenantRoutes: [registerPartTimeRoutes] };
}

async function fixture(label: string) {
  const w = await ptCrudWorld(testDb().db, label);
  const api = tenantApi(w.db, { authorize: w.authorize, clock: w.clock, ...(await routes()) });
  const { id, revision, effectiveDate } = await w.created(w.head({ adjustmentRange: [w.a, w.b] }));
  const path = `${BASE}/${id}/part-time-items`;
  const send = (method: string, itemId: string, options: RequestOptions) =>
    api.request(method, itemId ? `${path}/${itemId}` : path, { ...options, tenant: w.tenant.id, user: w.hr.id });
  const body = { operation: 1, employeeId: w.employeeId, departmentId: w.b };
  const post = (options: RequestOptions = {}) => send('POST', '', { ifMatch: revision, body, ...options });
  const state = () => w.state(id);
  return { ...w, id, revision, effectiveDate, path, send, body, post, state };
}

async function success(res: Response, status: number, adjustmentId: string, revision: number) {
  expect(res.status, await res.clone().text()).toBe(status);
  expect(res.headers.get('etag')).toBe(`"${revision}"`);
  const reply = (await res.json()) as { items: [{ id: string }] };
  expect(reply).toEqual({ adjustmentId, revision, items: [expect.any(Object)] });
  return reply.items[0];
}

it.each([1, 2, 3])('AC-OA-08 操作 %i 增改删，精确裁剪响应、缺省结束日、版本与审计', async (operation) => {
  const w = await fixture(`pt-http-${operation}`);
  const { id, revision, employeeId, effectiveDate } = w;
  const partTimeRecordId = operation === 1 ? undefined : await w.record(w.b);
  const departmentId = operation === 2 ? undefined : w.b;
  const body = { operation, employeeId, partTimeRecordId, departmentId };
  const item = await success(await w.post({ body }), 201, id, revision + 1);
  expect(item).toEqual({
    id: expect.any(String),
    seq: 1,
    operation,
    employeeId,
    partTimeRecordId: partTimeRecordId ?? null,
    departmentId: departmentId ?? null,
    positionId: null,
    endDate: operation === 1 ? null : addDays(effectiveDate, -1),
  });
  const patch = operation === 3 ? { departmentId: w.a } : { endDate: addDays(effectiveDate, operation === 1 ? 2 : -2) };
  const changed = await w.send('PATCH', item.id, { body: patch, ifMatch: revision + 1 });
  expect(await success(changed, 200, id, revision + 2)).toEqual({ ...item, ...patch });
  expect(await w.rows(id)).toMatchObject([{ id: item.id, ...patch }]);
  const options = { ifMatch: revision + 2, idempotencyKey: randomUUID() };
  const remove = () => w.send('DELETE', item.id, options);
  for (const res of [await remove(), await remove()]) {
    expect(await success(res, 200, id, revision + 3)).toEqual({ ...item, ...patch });
  }
  w.access.deniedButtons.add(operation === 1 ? 'Employment.PartTime' : 'Employment.PartTimeEdit');
  await expectError(await remove(), 403, 'FORBIDDEN');
  expect(await w.state()).toEqual({ revision: revision + 3, rows: [], audits: 3 });
});

it('AC-OA-08 缺版本、旧版本、多余字段与非法日期均不改行、版本或明细审计', async () => {
  const w = await fixture('pt-http-invalid');
  const row = await w.added(w.id, w.body);
  const before = await w.state();
  const patch = (body: object, ifMatch?: number) => w.send('PATCH', row.id, { body, ifMatch });
  await expectError(await patch({ endDate: null }), 400, 'REVISION_REQUIRED');
  await expectError(await patch({ endDate: null }, w.revision), 409, 'REVISION_CONFLICT');
  await expectError(await patch({ endDate: null, extra: true }, before.revision), 400, 'VALIDATION_FAILED');
  await expectError(await patch({ endDate: 'invalid' }, before.revision), 400, 'VALIDATION_FAILED');
  await expectError(await w.post({ body: { ...w.body, seq: 9 }, ifMatch: before.revision }), 400, 'VALIDATION_FAILED');
  const badDelete = await w.send('DELETE', row.id, { ifMatch: before.revision, body: { extra: true } });
  await expectError(badDelete, 400, 'VALIDATION_FAILED');
  expect(await w.state()).toEqual(before);
});

it('AC-OA-08 同键重放不重复写入，重判按钮、字段写权、任职范围，按当前查看权裁剪', async () => {
  const w = await fixture('pt-http-replay');
  const idempotencyKey = randomUUID();
  const replay = () => w.post({ idempotencyKey });
  const created = await success(await replay(), 201, w.id, w.revision + 1);
  const saved = await w.state();
  expect(await success(await replay(), 201, w.id, w.revision + 1)).toEqual(created);
  const changed = await w.post({ idempotencyKey, body: { ...w.body, departmentId: w.a } });
  await expectError(changed, 409, 'IDEMPOTENCY_CONFLICT');
  for (const [set, code] of [
    [w.access.deniedButtons, 'EditAdjustOrgDetailBtn'],
    [w.access.deniedFields, 'partTimeItems.departmentId'],
    [w.access.deniedButtons, 'Employment.PartTime'],
    [w.access.deniedFields, 'departmentId'],
  ] as const) {
    set.add(code);
    await expectError(await w.post({ ifMatch: saved.revision }), 403, 'FORBIDDEN');
    await expectError(await replay(), 403, 'FORBIDDEN');
    set.delete(code);
  }
  w.access.employment = only(w.subject);
  await expectError(await replay(), 404, 'NOT_FOUND');
  w.access.employment = ALL;
  w.access.hiddenFields.add('partTimeItems.employeeId');
  const projected = await success(await replay(), 201, w.id, w.revision + 1);
  expect(projected).not.toHaveProperty('employeeId');
  expect(projected).toMatchObject({ departmentId: w.b, id: created.id });
  expect(await w.state()).toEqual(saved);
});

it.each(['PATCH', 'DELETE'])('AC-OA-08 %s 陌生、他单、越范围行的两出口同一 404', async (method) => {
  const w = await fixture(`pt-http-miss-${method}`);
  const key = randomUUID();
  const direct = await success(await w.post({ idempotencyKey: key }), 201, w.id, w.revision + 1);
  const other = await w.added(await w.draft(), w.body);
  const ref = (await w.item(w.id, newOrg(w.b))).items[0]!.id;
  const linked = await w.added(w.id, { operation: 1, employeeId: w.employeeId, departmentItemId: ref });
  const before = await w.state();
  const send = (id: string, idempotencyKey?: string) =>
    w.send(method, id, {
      ifMatch: w.revision,
      idempotencyKey,
      body: method === 'PATCH' ? { endDate: null } : undefined,
    });
  await expectError(await send(direct.id), 409, 'REVISION_CONFLICT');
  await expectError(await send(direct.id, key), 409, 'IDEMPOTENCY_CONFLICT');
  const missing = await send(randomUUID());
  await expectError(missing, 404, 'NOT_FOUND');
  const expected = await missing.text();
  for (const occupied of [undefined, key]) {
    w.access.org = only(w.a);
    w.access.employment = ALL;
    for (const id of [randomUUID(), other.id, direct.id, linked.id]) {
      const res = await send(id, occupied);
      expect([res.status, await res.text()]).toEqual([404, expected]);
    }
    w.access.org = ALL;
    w.access.employment = only(w.subject);
    const res = await send(direct.id, occupied);
    expect([res.status, await res.text()]).toEqual([404, expected]);
  }
  expect(await w.state()).toEqual(before);
});

it('AC-OA-08 默认应用正常启动，三条写路由均未开放', async () => {
  const w = await fixture('pt-http-off');
  const row = await w.added(w.id, w.body);
  for (const method of ['POST', 'PATCH', 'DELETE'] as const) {
    const url = method === 'POST' ? w.path : `${w.path}/${row.id}`;
    const bodies = { POST: w.body, PATCH: { endDate: null }, DELETE: undefined };
    const body = bodies[method];
    const res = await w.call(method, url, { ifMatch: w.revision + 1, body });
    await expectError(res, 404, 'NOT_FOUND');
    expect(await res.json()).toEqual({ error: { code: 'NOT_FOUND', message: '接口不存在' } });
  }
});

it('AC-OA-08 删除同时缺字段权和任职范围时，不能从 403 推断真实行存在', async () => {
  const w = await fixture('pt-http-combined');
  const key = randomUUID();
  const direct = await success(await w.post({ idempotencyKey: key }), 201, w.id, w.revision + 1);
  const ended = await w.added(w.id, { operation: 2, employeeId: w.employeeId, partTimeRecordId: await w.record(w.b) });
  const before = await w.state();
  const remove = (id: string, idempotencyKey?: string) =>
    w.send('DELETE', id, { ifMatch: before.revision, idempotencyKey });
  w.access.deniedFields.add('partTimeItems.employeeId');
  await expectError(await remove(direct.id), 403, 'FORBIDDEN');
  const missing = await remove(randomUUID());
  await expectError(missing, 404, 'NOT_FOUND');
  const bytes = await missing.text();
  for (const occupied of [undefined, key]) {
    w.access.employment = only(w.subject);
    const employee = await remove(direct.id, occupied);
    expect([employee.status, await employee.text()]).toEqual([404, bytes]);
    w.access.employment = onlyPeople(w.a, w.employeeId);
    const source = await remove(ended.id, occupied);
    expect([source.status, await source.text()]).toEqual([404, bytes]);
  }
  expect(await w.state()).toEqual(before);
});

async function envelope(res: Response) {
  return { status: res.status, body: await res.text(), etag: res.headers.get('etag') };
}

it.each([2, 3])('AC-OA-08 R1-1 操作 %i 原兼职已结束且撤任职操作权，PATCH 首次及占键同形', async (operation) => {
  const w = await fixture(`pt-r1-expired-${operation}`);
  const partTimeRecordId = await w.record(w.b);
  const body = {
    operation,
    employeeId: w.employeeId,
    partTimeRecordId,
    departmentId: operation === 3 ? w.a : undefined,
  };
  const key = randomUUID();
  const row = await success(await w.post({ body, idempotencyKey: key }), 201, w.id, w.revision + 1);
  const ctx = {
    tenantId: w.tenant.id,
    userId: w.hr.id,
    timezone: w.tenant.timezone,
    now: w.clock(),
    commandId: randomUUID(),
    expectedRevision: 1,
  };
  const endDate = addDays(w.effectiveDate, -2);
  const changed = await w.inTenant((tx) => editPartTime(tx, ctx, partTimeRecordId, { endDate }));
  expect(changed.changed).toBe(true);
  const before = await w.state();
  const action = operation === 2 ? 'update' : 'create';
  w.access.deniedOps = new Set([`object.${action}@TenantBase.EmploymentRecord`]);
  const patch = (id: string, idempotencyKey?: string) =>
    w.send('PATCH', id, { ifMatch: before.revision, idempotencyKey, body: { endDate: null } });
  const unknown = await patch(randomUUID());
  await expectError(unknown, 404, 'NOT_FOUND');
  const missing = await envelope(unknown);
  const results = [];
  for (const occupied of [undefined, key]) {
    results.push(await envelope(await patch(randomUUID(), occupied)), await envelope(await patch(row.id, occupied)));
  }
  expect(results).toEqual([missing, missing, missing, missing]);
  expect(await w.state()).toEqual(before);
  // 删除无新侧，原兼职已结束不应掩盖撤权的 403，也不阻止有权者清理该行。
  const remove = () => w.send('DELETE', row.id, { ifMatch: before.revision });
  await expectError(await remove(), 403, 'FORBIDDEN');
  w.access.deniedOps.clear();
  await success(await remove(), 200, w.id, before.revision + 1);
});

it('AC-OA-08 R1-2 缺省结束日归一化后，重放仍复核首判字段，范围拒绝优先', async () => {
  const w = await fixture('pt-r1-normalized');
  const row = await w.added(w.id, { operation: 2, employeeId: w.employeeId, partTimeRecordId: await w.record(w.b) });
  expect(row.endDate).toBe(addDays(w.effectiveDate, -1));
  const options = { ifMatch: w.revision + 1, idempotencyKey: randomUUID(), body: { endDate: null } };
  const patch = () => w.send('PATCH', row.id, options);
  const saved = await patch();
  expect(await success(saved.clone(), 200, w.id, w.revision + 2)).toMatchObject({ endDate: row.endDate });
  const before = await w.state();
  expect(await envelope(await patch())).toEqual(await envelope(saved));
  w.access.deniedFields.add('partTimeItems.endDate');
  w.access.employment = only(w.subject);
  await expectError(await patch(), 404, 'NOT_FOUND');
  w.access.employment = ALL;
  await expectError(await patch(), 403, 'FORBIDDEN');
  expect(await w.state()).toEqual(before);
});

it.each(['组织', '职位'])('AC-OA-08 R1-3 重放新增，原%s明细已删除与仍在但隐藏同一 404', async (kind) => {
  const w = await fixture(`pt-r1-ref-${kind === '组织' ? 'org' : 'position'}`);
  const org = kind === '组织';
  const ref = org
    ? (await w.item(w.id, newOrg(w.b))).items[0]!.id
    : await w.inTenant(async (tx) => {
        const [position] = await tx
          .insert(orgAdjustmentPositionItems)
          .values({ tenantId: w.tenant.id, adjustmentId: w.id, seq: 1, adjustType: 1, orgId: w.b, name: '合成职位' })
          .returning({ id: orgAdjustmentPositionItems.id });
        return position!.id;
      });
  const target = org ? { departmentItemId: ref } : { departmentId: w.a, positionItemId: ref };
  const body = { operation: 1, employeeId: w.employeeId, ...target };
  const ifMatch = (await w.state()).revision;
  const options = { body, ifMatch, idempotencyKey: randomUUID() };
  const add = () => w.post(options);
  const row = await success(await add(), 201, w.id, ifMatch + 1);
  expect(row).toMatchObject({ [org ? 'departmentId' : 'positionId']: { itemRef: ref } });
  const patch = org ? { departmentId: w.a } : { positionItemId: null };
  await success(await w.send('PATCH', row.id, { ifMatch: ifMatch + 1, body: patch }), 200, w.id, ifMatch + 2);
  w.access.org = only(w.a);
  const hidden = await add();
  await expectError(hidden, 404, 'NOT_FOUND');
  w.access.org = ALL;
  const removed = org
    ? await w.deleteItem(w.id, ref)
    : await w.call('DELETE', `${BASE}/${w.id}/position-items/${ref}`, { ifMatch: ifMatch + 2 });
  expect(removed.status, await removed.clone().text()).toBe(200);
  w.access.org = only(w.a);
  const before = await w.state();
  expect(await envelope(await add())).toEqual(await envelope(hidden));
  expect(await w.state()).toEqual(before);
});

async function rebound() {
  const w = await fixture('pt-r1-rebound');
  const row = await w.added(w.id, { ...w.body, departmentId: w.a });
  const edit = {
    ifMatch: w.revision + 1,
    idempotencyKey: randomUUID(),
    body: { endDate: addDays(w.effectiveDate, 2) },
  };
  const move = { ifMatch: w.revision + 2, idempotencyKey: randomUUID(), body: { departmentId: w.b } };
  const patch = (options: RequestOptions) => w.send('PATCH', row.id, options);
  const original = await patch(edit);
  expect(await success(original.clone(), 200, w.id, w.revision + 2)).toMatchObject({ departmentId: w.a });
  expect(await success(await patch(move), 200, w.id, w.revision + 3)).toMatchObject({ departmentId: w.b });
  return { w, patch, edit, move, original };
}

it('AC-OA-08 R1-4 改绑乙后仅甲可见，原甲 PATCH 回执仍可按原状态、正文与 ETag 重放', async () => {
  const { w, patch, edit, original } = await rebound();
  const before = await w.state();
  w.access.org = only(w.a);
  w.access.main = only(w.subject);
  expect(await envelope(await patch(edit))).toEqual(await envelope(original));
  expect(await w.state()).toEqual(before);
});

it('AC-OA-08 R1-4 反向：改绑回执旧侧或新侧出范围均拒绝', async () => {
  const { w, patch, move } = await rebound();
  for (const org of [w.a, w.b]) {
    w.access.org = only(org);
    await expectError(await patch(move), 404, 'NOT_FOUND');
  }
});

it('AC-OA-08 R1-5 删除的字段来源是兼职明细授权守卫', () => {
  const key = `DELETE ${BASE}/:id/part-time-items/:itemId`;
  const policy = ORG_ADJUSTMENT_PART_TIME_POLICIES.lookup(key)!.policy;
  expect(policy.write?.fields).toEqual({ guard: 'orgAdjustment.partTimeItem' });
});

it('AC-OA-08 R1-6 缺主按钮且请求体非法，先拒绝按钮', async () => {
  const w = await fixture('pt-r1-button');
  w.access.deniedButtons.add('EditAdjustOrgDetailBtn');
  await expectError(await w.post({ body: { extra: true } }), 403, 'FORBIDDEN');
});
