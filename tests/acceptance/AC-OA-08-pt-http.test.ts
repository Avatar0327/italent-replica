/** BE-11e2-1d，R2-T08 §6.3、§9.3 路由 22～24。仅由测试应用装配。 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { addDays } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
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
