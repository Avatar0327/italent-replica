/** BE-16 16a-3b 准备办理与回写（docs/08_设计/R2-T01 §6.1、§8、§9；AC-EN-02 / AC-EN-03 / AC-EN-06 / AC-EN-BE16-06）。 */
import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import { addHire, entryAction, hireBody } from './AC-EN-BE2a-support.js';
import { ITEM_FIELDS, json, prepWorld, type PrepWorld } from './AC-EN-BE16-06-support.js';

const testDb = useTestDb();
const ZZ = 'ZZ_BE16_';
type Todo = { id: string; revision: number; businessId: string; businessRevision: number; name: string };
const target = ({ id, revision, businessId, businessRevision }: Todo) => ({
  id,
  revision,
  businessId,
  businessRevision,
});

const mine = async (request: ReturnType<PrepWorld['as']>) =>
  (await json<{ items: Todo[] }>(await request('GET', '/my/preparations'))).items;
const complete = (request: ReturnType<PrepWorld['as']>, todo: Todo, values: object = { remark: 'ZZ_BE16_DONE' }) =>
  request('POST', `/my/preparations/${todo.id}/complete`, {
    ifMatch: todo.revision,
    body: { values, businessId: todo.businessId, businessRevision: todo.businessRevision },
  });
// 同一时钟下多条通知的写入先后不确定，按种类排序后比较。
const kinds = (rows: { kind: string; recipientUserId: string }[], user: string) =>
  rows
    .filter((row) => row.recipientUserId === user)
    .map((row) => row.kind)
    .sort();

const emailFields = [{ code: 'workEmail', label: '工作邮箱', required: false, writeback: 'employee.workEmail' }];
const setEmailRules = async (w: PrepWorld) => {
  const current = await json<{ revision: number }>(await w.session.request('GET', '/entry-email-rules'));
  const rule = {
    name: 'ZZ_BE16_MAIL',
    priority: 1,
    orgIds: [w.org.id],
    prefixField: 'namePinyin',
    domain: 'example.com',
  };
  await json(
    await w.session.request('PUT', '/entry-email-rules', {
      ifMatch: current.revision,
      body: { entryEmailRules: [rule] },
    }),
  );
};
const workEmail = (w: PrepWorld, employeeId: string) =>
  withTenant(w.db, w.tenant, async (tx) => {
    const [row] = rowsOf<{ workEmail: string | null }>(
      await tx.execute(sql`SELECT work_email AS "workEmail" FROM personnel_employee_versions
        WHERE tenant_id=${w.tenant} AND employee_id=${employeeId} ORDER BY revision DESC LIMIT 1`),
    );
    return row?.workEmail ?? null;
  });

it('AC-EN-02 A41 生产装配按日发起并催办，A 完成撤销 B 待办并只完成一次', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_WORK_FLOW');
  const a = await w.member(ZZ + 'A');
  const b = await w.member(ZZ + 'B');
  await w.configure([
    { kind: 'member', id: a.id },
    { kind: 'member', id: b.id },
  ]);
  await w.pending(ZZ + 'FLOW', '2026-10-08');
  await w.poll();
  expect((await w.tasks()).map((row) => row.status)).toEqual(['scheduled']);
  expect(await w.notices()).toEqual([]);
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  expect((await w.tasks()).map((row) => row.status)).toEqual(['open']);
  expect(kinds(await w.notices(), a.id)).toEqual(['todo']);
  expect(kinds(await w.notices(), b.id)).toEqual(['todo']);
  w.clock.now = new Date('2026-10-06T12:00:00Z');
  await w.poll();
  await w.poll();
  expect(kinds(await w.notices(), a.id)).toEqual(['todo', 'urge']);
  const [todoA] = await mine(a.request);
  const [todoB] = await mine(b.request);
  expect(todoA).toMatchObject({ name: expect.stringContaining(ZZ) });
  const done = await json<{ id: string; status: string }>(await complete(a.request, todoA!));
  expect(done).toMatchObject({ id: todoA!.id, status: 'completed' });
  expect(await mine(b.request)).toEqual([]);
  expect((await complete(b.request, todoB!)).status).toBe(409);
  expect(kinds(await w.notices(), b.id)).toContain('message');
  w.clock.now = new Date('2026-10-07T12:00:00Z');
  await w.poll();
  expect(kinds(await w.notices(), a.id)).toEqual(['todo', 'urge']);
});

it('AC-EN-02 两人同时完成同一待办只成功一次', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_WORK_RACE');
  const a = await w.member(ZZ + 'RA');
  const b = await w.member(ZZ + 'RB');
  await w.configure([
    { kind: 'member', id: a.id },
    { kind: 'member', id: b.id },
  ]);
  await w.pending(ZZ + 'RACE', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [todoA] = await mine(a.request);
  const [todoB] = await mine(b.request);
  const results = await Promise.all([complete(a.request, todoA!), complete(b.request, todoB!)]);
  expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
  expect((await w.tasks()).map((row) => row.status)).toEqual(['completed']);
});

it('AC-EN-02 批量办理逐条回执，范围外条目按不存在处理', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_WORK_BATCH');
  const a = await w.member(ZZ + 'BA');
  const b = await w.member(ZZ + 'BB');
  await w.configure([{ kind: 'member', id: a.id }]);
  await w.configure([{ kind: 'member', id: b.id }]);
  await w.pending(ZZ + 'BATCH', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [own] = await mine(a.request);
  const [foreign] = await mine(b.request);
  const res = await a.request('POST', '/my/preparations/complete-batch', {
    ifMatch: 0,
    idempotencyKey: randomUUID(),
    body: { targets: [target(own!), target(foreign!)], values: { remark: 'ZZ_BE16_BATCH' } },
  });
  const body = await json<{ items: { id: string; status: string }[] }>(res, 202);
  expect(body.items).toEqual([{ id: own!.id, revision: expect.any(Number), status: 'completed' }]);
  expect((await w.tasks()).map((row) => row.status).sort()).toEqual(['completed', 'open']);
});

it('AC-EN-02 手动发起与催办按条目回执，未启用或重复发起不新增任务', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_WORK_MANUAL');
  const a = await w.member(ZZ + 'MA');
  const { item } = await w.configure([{ kind: 'member', id: a.id }]);
  const entry = await w.pending(ZZ + 'MANUAL', '2026-10-30');
  const base = `/entries/${entry.recordId}/preparations`;
  const start = () =>
    w.admin('POST', base + '/start', {
      ifMatch: entry.businessRevision,
      idempotencyKey: randomUUID(),
      body: { itemIds: [item.id] },
    });
  const first = await json<{ items: { itemId: string; status: string }[] }>(await start());
  // 手动发起不看开始日，直接成为可办待办并通知办理人（R2-T01 §6.1）。
  expect(first.items).toMatchObject([{ itemId: item.id, status: 'open' }]);
  expect((await w.tasks()).map((row) => row.status)).toEqual(['open']);
  expect(kinds(await w.notices(), a.id)).toEqual(['todo']);
  const remind = await w.admin('POST', base + '/remind', {
    ifMatch: entry.businessRevision,
    idempotencyKey: randomUUID(),
    body: { itemIds: [item.id] },
  });
  expect(remind.status, await remind.clone().text()).toBe(200);
  expect(await w.tasks()).toHaveLength(1);
  expect(kinds(await w.notices(), a.id)).toEqual(['todo', 'urge']);
});

it('AC-EN-06 邮箱回写：首规则失败任务保持待办，成功后写入人员档案，并发同前缀合法去重', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_WORK_EMAIL');
  const a = await w.member(ZZ + 'EA');
  await w.configure([{ kind: 'member', id: a.id }], {
    item: { category: 'work_email', fields: emailFields },
  });
  const first = await w.pending(ZZ + 'E1', '2026-10-08');
  const second = await w.pending(ZZ + 'E2', '2026-10-08');
  for (const entry of [first, second]) {
    await json(
      await w.api.request('PATCH', `/api/tenant/personnel/employees/${entry.employee.id}`, {
        tenant: w.tenant,
        user: w.user,
        ifMatch: 0,
        body: { namePinyin: 'ZhangSan' },
      }),
    );
  }
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const todos = await mine(a.request);
  expect(todos).toHaveLength(2);
  const denied = await complete(a.request, todos[0]!, {});
  expect(denied.status).toBe(409);
  expect((await w.tasks()).map((row) => row.status)).toEqual(['open', 'open']);
  await setEmailRules(w);
  const results = await Promise.all(todos.map((todo) => complete(a.request, todo, {})));
  expect(results.map((res) => res.status)).toEqual([200, 200]);
  const emails = [await workEmail(w, first.employee.id), await workEmail(w, second.employee.id)];
  expect([...emails].sort()).toEqual(['zhangsan1@example.com', 'zhangsan@example.com']);
});

it('AC-EN-06 重聘入职邮箱回写跳过但任务可完成', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_WORK_REHIRE');
  const a = await w.member(ZZ + 'RH');
  await w.configure([{ kind: 'member', id: a.id }], { item: { category: 'work_email', fields: emailFields } });
  await setEmailRules(w);
  const employee = await w.session.employee(ZZ + 'REHIRE', ZZ + 'RH01');
  const hired = await w.session.business(
    employee.id,
    {
      kind: 'hire',
      mode: 'direct',
      effectiveDate: '2026-01-05',
      fields: { employType: 'internal', departmentId: w.org.id },
    },
    employee.revision,
  );
  const left = await w.session.business(
    employee.id,
    { kind: 'leave', mode: 'direct', lastWorkDate: '2026-03-31', fields: {} },
    hired.employeeRevision,
  );
  const added = await addHire(
    w.session,
    { id: employee.id, revision: left.employeeRevision },
    { ...hireBody(w.org.id, '2026-10-08', { pendingEntry: true }), kind: 'rehire' },
  );
  expect(added.status, await added.clone().text()).toBe(201);
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [todo] = await mine(a.request);
  expect((await complete(a.request, todo!, {})).status).toBe(200);
  expect(await workEmail(w, employee.id)).toBeNull();
});

it('AC-EN-06 工号回写写入主档并同步待入职快照，重复工号 409 且待办保持', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_WORK_CODE');
  const a = await w.member(ZZ + 'CA');
  await w.configure([{ kind: 'member', id: a.id }], {
    item: {
      category: 'employee_code',
      fields: [{ code: 'code', label: '工号', required: true, writeback: 'employee.code' }],
    },
  });
  const taken = await w.session.employee(ZZ + 'TAKEN', ZZ + 'TAKEN01');
  // Offer 同步建的员工带临时工号（OFR-…），只有它允许被准备事项替换（U11）。
  const entry = await w.pending(ZZ + 'CODE', '2026-10-08', 'OFR-' + ZZ + 'TMP01');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [todo] = await mine(a.request);
  expect(taken.id).not.toBe(entry.employee.id);
  expect((await complete(a.request, todo!, { code: ZZ.toLowerCase() + 'taken01' })).status).toBe(409);
  expect((await w.tasks()).map((row) => row.status)).toEqual(['open']);
  const saved = await complete(a.request, todo!, { code: ZZ + 'NEW01' });
  expect(saved.status, await saved.clone().text()).toBe(200);
  const stored = await w.session.request('GET', `/employees/${entry.employee.id}`);
  expect(await json(stored)).toMatchObject({ code: ZZ + 'NEW01' });
});

it('AC-EN-03 改期保留已办准备，未办按新日期重排催办并通知当前办理人', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_WORK_POSTPONE');
  const a = await w.member(ZZ + 'PA');
  await w.configure([{ kind: 'member', id: a.id }]);
  await w.configure([{ kind: 'member', id: a.id }]);
  const entry = await w.pending(ZZ + 'POSTPONE', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const todos = await mine(a.request);
  expect(todos).toHaveLength(2);
  expect((await complete(a.request, todos[0]!)).status).toBe(200);
  const moved = await entryAction(w, entry.recordId, 'postpone', { effectiveDate: '2026-10-20' });
  expect(moved.status, await moved.clone().text()).toBe(200);
  expect((await w.tasks()).map((row) => [row.status, row.nextRemindOn])).toEqual(
    expect.arrayContaining([
      ['completed', null],
      ['open', '2026-10-18'],
    ]),
  );
  expect(kinds(await w.notices(), a.id)).toEqual(['message', 'todo', 'todo']);
  w.clock.now = new Date('2026-10-06T12:00:00Z');
  await w.poll();
  expect(kinds(await w.notices(), a.id)).toEqual(['message', 'todo', 'todo']);
  w.clock.now = new Date('2026-10-18T12:00:00Z');
  await w.poll();
  expect(kinds(await w.notices(), a.id)).toEqual(['message', 'todo', 'todo', 'urge']);
});

it('AC-EN-03 改期与未到期的发起交错不产生旧日期待办', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_WORK_POSTPONE_LATE');
  const a = await w.member(ZZ + 'PL');
  await w.configure([{ kind: 'member', id: a.id }]);
  const entry = await w.pending(ZZ + 'POSTPONE_LATE', '2026-10-08');
  await w.poll();
  expect((await w.tasks()).map((row) => row.status)).toEqual(['scheduled']);
  await entryAction(w, entry.recordId, 'postpone', { effectiveDate: '2026-10-20' });
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  expect(await mine(a.request)).toEqual([]);
  expect(await w.notices()).toEqual([]);
  w.clock.now = new Date('2026-10-17T12:00:00Z');
  await w.poll();
  expect(await mine(a.request)).toHaveLength(1);
  expect(kinds(await w.notices(), a.id)).toEqual(['todo']);
});

it('AC-EN-BE16-06 办理接口读不到他人待办，表单字段不含回写映射', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_WORK_ISOLATION');
  const a = await w.member(ZZ + 'IA');
  const b = await w.member(ZZ + 'IB');
  await w.configure([{ kind: 'member', id: a.id }]);
  await w.pending(ZZ + 'ISO', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [todo] = await mine(a.request);
  expect(await mine(b.request)).toEqual([]);
  expect((await b.request('GET', `/my/preparations/${todo!.id}`)).status).toBe(404);
  expect((await complete(b.request, todo!)).status).toBe(404);
  const detail = await json<{ fields: object[] }>(await a.request('GET', `/my/preparations/${todo!.id}`));
  expect(detail.fields).toEqual(ITEM_FIELDS);
  expect((await complete(a.request, todo!, { unknown: 'x' })).status).toBe(400);
  expect((await complete(a.request, todo!, {})).status).toBe(400);
  expect((await complete(a.request, { ...todo!, revision: todo!.revision + 1 })).status).toBe(409);
});
