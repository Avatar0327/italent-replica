/**
 * BE-16 16a-3b 第 2、3、4 轮返工（第 4 轮 P2-2 / 4 / 11 用例在文件末尾；第 3 轮 P2-2 / 3 / 4 / 5 / 7 / 10 用例在文件末尾）：待入职编辑联动回收、
 * 重放按当前受托裁剪、批量版本前置与可用动作、
 * 有界调度、改期 / 恢复后重新发起、逐日催办、通知文案、工号留空。docs/08_设计/R2-T01 §6.1、§8、§9.1。
 * 办理请求按 §9.1 新契约：单条 `{values, businessId, businessRevision}`，批量逐行 `{id, revision, businessId, businessRevision}`。
 */
import { createHash, randomUUID } from 'node:crypto';
import { and, commandLedger, eq, sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import { PREPARATION } from '../../apps/api/src/modules/onboarding/preparation-work-access.js';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import type * as PreparationWork from '../../apps/api/src/modules/onboarding/preparation-work.js';
import { addHire, businessRevision, entryAction, hireBody } from './AC-EN-BE2a-support.js';
import { BASE, json, prepWorld, type PrepWorld } from './AC-EN-BE16-06-support.js';
import { parseCommandResult } from '../../apps/web/src/foundation/forms/command-result.js';
import { failWith500, withLedgerFault } from './support/f537-rollback.js';
import { tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

type WorkModule = typeof PreparationWork;
const fault = vi.hoisted(() => ({ failOn: undefined as undefined | string, calls: [] as string[] }));
vi.mock('../../apps/api/src/modules/onboarding/preparation-work.js', async (importOriginal) => {
  const original = await importOriginal<WorkModule>();
  return {
    ...original,
    completePreparation: async (...args: Parameters<WorkModule['completePreparation']>) => {
      fault.calls.push(args[2]);
      if (fault.failOn === args[2]) {
        fault.failOn = undefined;
        throw new Error('ZZ_BE16_STORAGE_DOWN');
      }
      return original.completePreparation(...args);
    },
  };
});

const testDb = useTestDb();
const ZZ = 'ZZ_BE16_R2_';
type Todo = {
  id: string;
  revision: number;
  businessId: string;
  businessRevision: number;
  name: string;
  availableActions?: string[];
};
type Request = ReturnType<PrepWorld['as']>;

const mine = async (request: Request) =>
  (await json<{ items: Todo[] }>(await request('GET', '/my/preparations'))).items;
const complete = (request: Request, todo: Todo, values: object = { remark: 'ZZ_BE16_DONE' }) =>
  request('POST', `/my/preparations/${todo.id}/complete`, {
    ifMatch: todo.revision,
    body: { values, businessId: todo.businessId, businessRevision: todo.businessRevision },
  });
const batch = (request: Request, todos: Todo[], key: string, values: object = { remark: 'ZZ_BE16_BATCH' }) =>
  request('POST', '/my/preparations/complete-batch', {
    ifMatch: 0,
    idempotencyKey: key,
    body: {
      targets: todos.map(({ id, revision, businessId, businessRevision }) => ({
        id,
        revision,
        businessId,
        businessRevision,
      })),
      values,
    },
  });
const count = (rows: { kind: string; recipientUserId: string }[], user: string, kind: string) =>
  rows.filter((row) => row.recipientUserId === user && row.kind === kind).length;

it('AC-EN-06 P2-1 待入职部门移出规则范围：同一次编辑后待办消失，原受托人无法再办理', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R2_MOVE');
  const a = await w.member(ZZ + 'MA');
  await w.configure([{ kind: 'member', id: a.id }]);
  const other = await w.session.org(ZZ + 'OTHER_ORG', { establishedOn: '2026-01-01' });
  const entry = await w.pending(ZZ + 'MOVE', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [todo] = await mine(a.request);
  expect(todo).toBeDefined();
  const edit = await w.session.request('PATCH', `/records/${entry.recordId}`, {
    ifMatch: await businessRevision(w, entry.recordId),
    body: { fields: { departmentId: other.id } },
  });
  expect(edit.status, await edit.clone().text()).toBe(200);
  expect(await mine(a.request)).toEqual([]);
  expect([404, 409]).toContain((await complete(a.request, todo!)).status);
  expect((await w.tasks()).map((row) => row.status)).toEqual(['closed']);
});

it('AC-EN-06 P2-2 受托关系撤销后，同键批量重放不再披露原任务与失败原因', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R2_REPLAY');
  const a = await w.member(ZZ + 'RA');
  await w.configure([{ kind: 'member', id: a.id }]);
  const entry = await w.pending(ZZ + 'REPLAY', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const todos = await mine(a.request);
  const key = randomUUID();
  const first = await json<{ items: { id: string; status: string }[] }>(await batch(a.request, todos, key, {}), 202);
  expect(first.items).toMatchObject([{ id: todos[0]!.id, status: 'failed' }]);
  const cancelled = await entryAction(w, entry.recordId, 'cancel', {});
  expect(cancelled.status, await cancelled.clone().text()).toBe(200);
  expect(await mine(a.request)).toEqual([]);
  const replay = await json<{ items: unknown[] }>(await batch(a.request, todos, key, {}), 202);
  expect(replay.items).toEqual([]);
});

it('AC-EN-06 P2-3 批量逐行校验任务版本与业务版本，一行陈旧一行正常；单条办理校验客户端业务版本', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R2_VERSION');
  const a = await w.member(ZZ + 'VA');
  for (let i = 0; i < 3; i++) await w.configure([{ kind: 'member', id: a.id }]);
  await w.pending(ZZ + 'VERSION', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const todos = await mine(a.request);
  expect(todos).toHaveLength(3);
  const row = (todo: (typeof todos)[number], patch: object = {}) => ({
    id: todo.id,
    revision: todo.revision,
    businessId: todo.businessId,
    businessRevision: todo.businessRevision,
    ...patch,
  });
  const targets = [
    row(todos[0]!, { revision: todos[0]!.revision + 1 }),
    row(todos[1]!, { businessRevision: todos[1]!.businessRevision + 1 }),
    row(todos[2]!),
  ];
  const result = await json<{ items: { id: string; status: string; code?: string }[] }>(
    await a.request('POST', '/my/preparations/complete-batch', {
      ifMatch: 0,
      idempotencyKey: randomUUID(),
      body: { targets, values: { remark: 'ZZ_BE16_VERSION' } },
    }),
    202,
  );
  expect(result.items).toMatchObject([
    { id: todos[0]!.id, status: 'failed', code: 'REVISION_CONFLICT' },
    { id: todos[1]!.id, status: 'failed', code: 'BUSINESS_REVISION_CONFLICT' },
    { id: todos[2]!.id, status: 'completed' },
  ]);
  const stale = await a.request('POST', `/my/preparations/${todos[0]!.id}/complete`, {
    ifMatch: todos[0]!.revision,
    body: { values: { remark: 'ZZ_BE16_VERSION' }, businessId: todos[0]!.businessId, businessRevision: 0 },
  });
  expect(stale.status, await stale.clone().text()).toBe(409);
});

it('AC-EN-06 P2-3 准备清单与本人待办按写入口同权限和状态投影可用动作，只有查看权时为空', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R2_ACTIONS');
  const a = await w.member(ZZ + 'AA');
  await w.configure([{ kind: 'member', id: a.id }]);
  await w.configure([{ kind: 'member', id: a.id }], { rule: { startDaysBefore: 1 } });
  const entry = await w.pending(ZZ + 'ACTIONS', '2026-10-20');
  w.clock.now = new Date('2026-10-17T12:00:00Z');
  await w.poll();
  const list = (request: Request) => request('GET', `/entries/${entry.recordId}/preparations`);
  type Rows = { items: { status: string; availableActions?: string[] }[] };
  const rows = await json<Rows>(await list(w.admin));
  expect(rows.items.map(({ status, availableActions }) => [status, availableActions])).toEqual(
    expect.arrayContaining([
      ['open', ['remind']],
      ['scheduled', ['start']],
    ]),
  );
  expect((await mine(a.request))[0]!.availableActions).toEqual(expect.arrayContaining(['complete']));
  const readOnly = tenantApi(w.db, {
    authorize: (req) => req.action !== 'object.update' && req.action !== 'object.button',
    clock: () => w.clock.now,
  });
  const asReader =
    (user: string): Request =>
    (method, path, options = {}) =>
      readOnly.request(method, BASE + path, { tenant: w.tenant, user, ...options });
  const viewed = await json<Rows>(await list(asReader(w.user)));
  expect(viewed.items.length).toBeGreaterThan(0);
  expect(viewed.items.map(({ availableActions }) => availableActions)).toEqual(viewed.items.map(() => []));
  const own = await json<{ items: Todo[] }>(await asReader(a.id)('GET', '/my/preparations'));
  expect(own.items.map(({ availableActions }) => availableActions)).toEqual(own.items.map(() => []));
});

it('AC-EN-06 P2-4 批量中途存储故障后同键续跑：已落地的项不重办，只处理未落地项', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R2_RESUME');
  const a = await w.member(ZZ + 'XA');
  for (let i = 0; i < 2; i++) await w.configure([{ kind: 'member', id: a.id }]);
  await w.pending(ZZ + 'RESUME', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const todos = await mine(a.request);
  const targets = todos.map(({ id, revision, businessId, businessRevision }) => ({
    id,
    revision,
    businessId,
    businessRevision,
  }));
  const key = randomUUID();
  const send = () =>
    a.request('POST', '/my/preparations/complete-batch', {
      ifMatch: 0,
      idempotencyKey: key,
      body: { targets, values: { remark: 'ZZ_BE16_RESUME' } },
    });
  fault.calls = [];
  fault.failOn = todos[1]!.id;
  expect((await send()).status).toBeGreaterThanOrEqual(500);
  expect((await w.tasks()).map((row) => row.status).sort()).toEqual(['completed', 'open']);
  fault.calls = [];
  const resumed = await json<{ items: { id: string; status: string }[] }>(await send(), 202);
  expect(fault.calls).toEqual([todos[1]!.id]);
  expect(resumed.items.map(({ status }) => status)).toEqual(['completed', 'completed']);
});

const ruleIn = (w: PrepWorld, orgId: string) => async (assignee: string) => {
  const code = ZZ + uniqueSuffix().toUpperCase();
  const item = await json<{ id: string }>(
    await w.admin('POST', '/preparation-items', {
      ifMatch: 0,
      body: { category: 'other', code, name: code, fields: [] },
    }),
    201,
  );
  await json(
    await w.admin('POST', '/preparation-rules', {
      ifMatch: 0,
      body: {
        itemId: item.id,
        name: code + '_RULE',
        priority: 10,
        orgIds: [orgId],
        startDaysBefore: null,
        assignees: [{ kind: 'member', id: assignee }],
      },
    }),
    201,
  );
  return item.id;
};

it('AC-EN-03 P2-6 已办或已关闭任务的案件改期后，按当前规则补发欠缺的新事项', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R2_RELAUNCH');
  const a = await w.member(ZZ + 'LA');
  await w.configure([{ kind: 'member', id: a.id }]);
  const entry = await w.pending(ZZ + 'RELAUNCH', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [todo] = await mine(a.request);
  expect((await complete(a.request, todo!)).status).toBe(200);
  await ruleIn(w, w.org.id)(a.id);
  const moved = await entryAction(w, entry.recordId, 'postpone', { effectiveDate: '2026-10-20' });
  expect(moved.status, await moved.clone().text()).toBe(200);
  await w.poll();
  expect((await w.tasks()).map((row) => row.status).sort()).toEqual(['completed', 'open']);
});

it('AC-EN-03 P2-6 取消后改期恢复，已办保留，恢复后按当前规则补发新事项', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R2_RESTORE');
  const a = await w.member(ZZ + 'SA');
  await w.configure([{ kind: 'member', id: a.id }]);
  const entry = await w.pending(ZZ + 'RESTORE', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [todo] = await mine(a.request);
  expect((await complete(a.request, todo!)).status).toBe(200);
  expect((await entryAction(w, entry.recordId, 'cancel', {})).status).toBe(200);
  await ruleIn(w, w.org.id)(a.id);
  const restored = await entryAction(w, entry.recordId, 'postpone', { effectiveDate: '2026-10-20' });
  expect(restored.status, await restored.clone().text()).toBe(200);
  await w.poll();
  expect((await w.tasks()).map((row) => row.status).sort()).toEqual(['completed', 'open']);
});

it('AC-EN-02 P2-7 自动催办逐个租户业务日推进：同日重跑不重复，次日仍未办继续催；手动命令与自动日键分开', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R2_URGE');
  const a = await w.member(ZZ + 'UA');
  const { item } = await w.configure([{ kind: 'member', id: a.id }]);
  const entry = await w.pending(ZZ + 'URGE', '2026-10-12');
  w.clock.now = new Date('2026-10-09T12:00:00Z');
  await w.poll();
  w.clock.now = new Date('2026-10-10T12:00:00Z');
  await w.poll();
  await w.poll();
  expect(count(await w.notices(), a.id, 'urge')).toBe(1);
  w.clock.now = new Date('2026-10-11T12:00:00Z');
  await w.poll();
  expect(count(await w.notices(), a.id, 'urge')).toBe(2);
  const remind = async (key: string) => {
    const res = await w.admin('POST', `/entries/${entry.recordId}/preparations/remind`, {
      ifMatch: await businessRevision(w, entry.recordId),
      idempotencyKey: key,
      body: { itemIds: [item.id] },
    });
    expect(res.status, await res.clone().text()).toBe(200);
  };
  await remind('2026-10-11');
  await remind('2026-10-11');
  expect(count(await w.notices(), a.id, 'urge')).toBe(3);
  await remind('2026-10-12');
  expect(count(await w.notices(), a.id, 'urge')).toBe(4);
});

it('AC-EN-02 P2-8 准备通知接入受限文案：标题、正文有内容且状态为待投递', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R2_NOTICE');
  const a = await w.member(ZZ + 'NA');
  await w.configure([{ kind: 'member', id: a.id }]);
  await w.pending(ZZ + 'NOTICE', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const res = await w.api.request('GET', '/api/tenant/approval/notifications', { tenant: w.tenant, user: a.id });
  const { items } = await json<{
    items: { template: string; title: string | null; body: string | null; status: string }[];
  }>(res);
  const todo = items.find((item) => item.template === 'onboarding_preparation_todo');
  expect(todo).toMatchObject({
    title: expect.stringContaining('准备'),
    body: expect.stringContaining('ZZ_BE16_'),
    status: 'pending',
  });
});

it('AC-EN-06 P2-9 工号字段非必填且留空：回写前拒绝并保持待办，主档与任职快照不变', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R2_CODE');
  const a = await w.member(ZZ + 'CA');
  await w.configure([{ kind: 'member', id: a.id }], {
    item: {
      category: 'employee_code',
      fields: [{ code: 'code', label: '工号', required: false, writeback: 'employee.code' }],
    },
  });
  const temporary = 'OFR-' + ZZ + 'TMP01';
  const entry = await w.pending(ZZ + 'CODE', '2026-10-08', temporary);
  const jobNumber = (await w.session.record(entry.recordId)).fields.jobNumber ?? null;
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [todo] = await mine(a.request);
  const blank = await complete(a.request, todo!, {});
  expect(blank.status, await blank.clone().text()).toBe(400);
  expect((await w.tasks()).map((row) => row.status)).toEqual(['open']);
  expect(await json(await w.session.request('GET', `/employees/${entry.employee.id}`))).toMatchObject({
    code: temporary,
  });
  expect((await w.session.record(entry.recordId)).fields.jobNumber ?? null).toEqual(jobNumber);
});

/**
 * 先建若干匹配规则的待入职，取案件 id 最大者为目标；再补不匹配规则的待入职，直到 id 排在目标之前的不匹配案件达到
 * `misses` 个。旧实现每轮只取按 id 排序的前 100 个无任务案件，目标永远排在窗口之外。
 */
async function queueBehindMisses(w: PrepWorld, misses: number) {
  const other = await w.session.org(ZZ + 'MISS_ORG', { establishedOn: '2026-01-01' });
  const hits: string[] = [];
  for (let i = 0; i < 8; i++) hits.push((await w.pending(`${ZZ}HIT${i}`, '2026-10-08')).employee.id);
  const cases = () =>
    withTenant(w.db, w.tenant, async (tx) =>
      rowsOf<{ id: string; employeeId: string }>(
        await tx.execute(
          sql`SELECT id, employee_id AS "employeeId" FROM onboarding_entry_cases WHERE tenant_id = ${w.tenant}`,
        ),
      ),
    );
  const target = (await cases())
    .filter((row) => hits.includes(row.employeeId))
    .map((row) => row.id)
    .sort()
    .at(-1)!;
  const before = async () => (await cases()).filter((row) => !hits.includes(row.employeeId) && row.id < target).length;
  for (let n = 0; n < misses * 4 && (await before()) < misses; n++) {
    const employee = await w.session.employee(`${ZZ}MISS${n}`);
    const added = await addHire(w.session, employee, hireBody(other.id, '2026-10-08', { pendingEntry: true }));
    expect(added.status, await added.clone().text()).toBe(201);
  }
  expect(await before()).toBeGreaterThanOrEqual(misses);
  return target;
}

it('AC-EN-02 P2-5 前 100 个候选都不匹配规则时，第 101 个匹配候选在有限轮次内仍能被发起', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R2_WINDOW');
  const a = await w.member(ZZ + 'WA');
  await w.configure([{ kind: 'member', id: a.id }]);
  const target = await queueBehindMisses(w, 100);
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  const launched = async () =>
    withTenant(
      w.db,
      w.tenant,
      async (tx) =>
        rowsOf<{ id: string }>(
          await tx.execute(
            sql`SELECT id FROM onboarding_preparation_tasks WHERE tenant_id = ${w.tenant} AND case_id = ${target}`,
          ),
        ).length,
    );
  for (let i = 0; i < 3 && !(await launched()); i++) await w.poll();
  expect(await launched()).toBe(1);
}, 180_000);

it('AC-EN-06 两条邮箱规则都命中时首条失败不回退次条：待办保持，邮箱不写入（EN-R12）', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R2_MAILRULES');
  const a = await w.member(ZZ + 'MA');
  await w.configure([{ kind: 'member', id: a.id }], {
    item: {
      category: 'work_email',
      fields: [{ code: 'workEmail', label: '工作邮箱', required: false, writeback: 'employee.workEmail' }],
    },
  });
  const entry = await w.pending(ZZ + 'MAIL', '2026-10-08');
  await json(
    await w.api.request('PATCH', `/api/tenant/personnel/employees/${entry.employee.id}`, {
      tenant: w.tenant,
      user: w.user,
      ifMatch: 0,
      body: { namePinyin: 'ZhangSan' },
    }),
  );
  const current = await json<{ revision: number }>(await w.session.request('GET', '/entry-email-rules'));
  const rule = (name: string, priority: number, prefixField: string) => ({
    name,
    priority,
    orgIds: [w.org.id],
    prefixField,
    domain: 'example.com',
  });
  // 首条用“姓名拼音首字母”：该员工没有首字母 → 前缀为空失败；次条“姓名全拼”本可成功，但不得兜底
  await json(
    await w.session.request('PUT', '/entry-email-rules', {
      ifMatch: current.revision,
      body: { entryEmailRules: [rule('ZZ_BE16_FIRST', 1, 'pinyinInitials'), rule('ZZ_BE16_SECOND', 2, 'namePinyin')] },
    }),
  );
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [todo] = await mine(a.request);
  const denied = await complete(a.request, todo!, {});
  expect(denied.status, await denied.clone().text()).toBe(409);
  expect((await w.tasks()).map((row) => row.status)).toEqual(['open']);
  const emails = await withTenant(w.db, w.tenant, async (tx) =>
    rowsOf<{ workEmail: string | null }>(
      await tx.execute(sql`SELECT work_email AS "workEmail" FROM personnel_employee_versions
        WHERE tenant_id = ${w.tenant} AND employee_id = ${entry.employee.id}`),
    ),
  );
  expect(emails.every((row) => row.workEmail === null)).toBe(true);
});

const failuresOf = (w: PrepWorld) =>
  withTenant(w.db, w.tenant, async (tx) =>
    rowsOf<{ failures: number; retryAt: string | null }>(
      await tx.execute(sql`SELECT prep_failures AS failures, prep_retry_at::text AS "retryAt"
        FROM onboarding_entry_cases WHERE tenant_id = ${w.tenant}`),
    ),
  );

it('AC-EN-06 P2-2（第 3 轮）他人先办完后，本人同键批量重放不再披露原任务与失败原因', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R3_REPLAY');
  const [a, b] = [await w.member(ZZ + 'R3A'), await w.member(ZZ + 'R3B')];
  await w.configure([
    { kind: 'member', id: a.id },
    { kind: 'member', id: b.id },
  ]);
  await w.pending(ZZ + 'R3REPLAY', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const todos = await mine(a.request);
  const key = randomUUID();
  const first = await json<{ items: { status: string }[] }>(await batch(a.request, todos, key, {}), 202);
  expect(first.items).toMatchObject([{ status: 'failed' }]);
  expect((await complete(b.request, (await mine(b.request))[0]!)).status).toBe(200);
  expect(await mine(a.request)).toEqual([]);
  const replay = await json<{ items: unknown[] }>(await batch(a.request, todos, key, {}), 202);
  expect(replay.items).toEqual([]);
});

it('AC-EN-06 P2-2（第 3 轮）HR 取消入职后，独立回查办理结果与单条重放一样按当前受托关系 404', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R3_RESULT');
  const a = await w.member(ZZ + 'R3RA');
  await w.configure([{ kind: 'member', id: a.id }]);
  const entry = await w.pending(ZZ + 'R3RESULT', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [todo] = await mine(a.request);
  const key = randomUUID();
  const done = await a.request('POST', `/my/preparations/${todo!.id}/complete`, {
    ifMatch: todo!.revision,
    idempotencyKey: key,
    body: { values: { remark: 'ZZ_BE16_R3' }, businessId: todo!.businessId, businessRevision: todo!.businessRevision },
  });
  expect(done.status, await done.clone().text()).toBe(200);
  const result = () => w.api.request('GET', `/api/tenant/commands/${key}/result`, { tenant: w.tenant, user: a.id });
  expect(await json(await result())).toMatchObject({ businessId: todo!.id, revision: todo!.revision + 1 });
  expect((await entryAction(w, entry.recordId, 'cancel', {})).status).toBe(200);
  expect((await result()).status).toBe(404);
});

it('AC-EN-06 P2-3（第 3 轮）能读但写范围不含该待入职时，清单不显示写入口会拒绝的动作', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R3_SCOPE');
  const a = await w.member(ZZ + 'R3SA');
  const { item } = await w.configure([{ kind: 'member', id: a.id }]);
  const entry = await w.pending(ZZ + 'R3SCOPE', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  // 范围只含这个员工本人（按人）：读按“记录部门 或 员工”取并集可见；写要求部门与员工同时在范围内，不成立
  const limited: Authorizer = () => true;
  registerScopeProvider(limited, {
    authorize: async () => true,
    scope: async () => ({ all: false, hasDataPermission: true, orgIds: [], personIds: [entry.employee.id] }),
    fields: async () => new Set(['id', 'revision', 'status']),
  });
  const api = tenantApi(w.db, { authorize: limited, clock: () => w.clock.now });
  const as = (method: string, path: string, options: Record<string, unknown> = {}) =>
    api.request(method, BASE + path, { tenant: w.tenant, user: w.user, ...options });
  const rows = await json<{ items: { status: string; availableActions: string[] }[] }>(
    await as('GET', `/entries/${entry.recordId}/preparations`),
  );
  const remind = await as('POST', `/entries/${entry.recordId}/preparations/remind`, {
    ifMatch: await businessRevision(w, entry.recordId),
    body: { itemIds: [item.id] },
  });
  expect(remind.status).toBe(404);
  expect(rows.items.map(({ availableActions }) => availableActions)).toEqual([[]]);
});

it('AC-EN-06 P2-4（第 3 轮）确定失败的子项落回执：存储故障后原键重提不重办，业务版本推进也不改结论', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R3_FAILED');
  const a = await w.member(ZZ + 'R3FA');
  for (let i = 0; i < 2; i++) await w.configure([{ kind: 'member', id: a.id }]);
  const entry = await w.pending(ZZ + 'R3FAILED', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const todos = await mine(a.request);
  const targets = todos.map(({ id, revision, businessId, businessRevision }, index) => ({
    id,
    revision,
    businessId,
    // 首项携带“下一个业务版本”：现在版本冲突；业务被编辑推进一版后，同样的请求会变成可办理
    businessRevision: index === 0 ? businessRevision + 1 : businessRevision,
  }));
  const key = randomUUID();
  const send = () =>
    a.request('POST', '/my/preparations/complete-batch', {
      ifMatch: 0,
      idempotencyKey: key,
      body: { targets, values: { remark: 'ZZ_BE16_R3' } },
    });
  fault.failOn = todos[1]!.id;
  expect((await send()).status).toBeGreaterThanOrEqual(500);
  const edit = await w.session.request('PATCH', `/records/${entry.recordId}`, {
    ifMatch: await businessRevision(w, entry.recordId),
    body: { fields: { place: 'ZZ_BE16_R3_PLACE' } },
  });
  expect(edit.status, await edit.clone().text()).toBe(200);
  fault.calls = [];
  const resumed = await json<{ items: { id: string; status: string; code?: string }[] }>(await send(), 202);
  expect(fault.calls).toEqual([todos[1]!.id]);
  expect(resumed.items).toMatchObject([
    { id: todos[0]!.id, status: 'failed', code: 'BUSINESS_REVISION_CONFLICT' },
    // 业务已被编辑推进一版，次项携带的旧版本同样确定冲突；首项若被重办则会因“下一个版本”而变成已办
    { id: todos[1]!.id, status: 'failed', code: 'BUSINESS_REVISION_CONFLICT' },
  ]);
  // 失败回执落台账后，业务失败审计各记一次（首项第一次提交时，次项续跑时），续跑不为首项重复记录
  const audited = await withTenant(w.db, w.tenant, async (tx) =>
    rowsOf<{ n: number }>(
      await tx.execute(sql`SELECT count(*)::int AS n FROM audit_command_failures
        WHERE tenant_id = ${w.tenant} AND outcome = 'business_failed' AND http_status < 500
          AND command_id LIKE 'be16-prep:%'`),
    ),
  );
  expect(audited[0]!.n).toBe(2);
});

it('AC-EN-02 P2-5（第 3 轮）到期事项发起失败（无直线上级）进入退避，同日重跑不再立即入选', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R3_BACKOFF');
  await w.configure([{ kind: 'direct_manager' }]);
  await w.pending(ZZ + 'R3BACKOFF', '2026-10-08');
  await w.poll();
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [first] = await failuresOf(w);
  expect(first).toMatchObject({ failures: 1, retryAt: expect.any(String) });
  await w.poll();
  expect((await failuresOf(w))[0]).toMatchObject({ failures: 1 });
}, 75_000);

it('AC-EN-02 P2-7（第 3 轮）轮询错过入职日后恢复：不补发过期催办，只清理调度日期', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R3_LAPSED');
  const a = await w.member(ZZ + 'R3LA');
  await w.configure([{ kind: 'member', id: a.id }]);
  await w.pending(ZZ + 'R3LAPSED', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  expect((await w.tasks()).map((row) => row.nextRemindOn)).toEqual(['2026-10-06']);
  w.clock.now = new Date('2026-10-09T12:00:00Z');
  await w.poll();
  expect(count(await w.notices(), a.id, 'urge')).toBe(0);
  expect((await w.tasks()).map((row) => row.nextRemindOn)).toEqual([null]);
});

it('AC-EN-02 P2-10（第 3 轮）事项名含替换特殊字符时，通知正文保持名称原文', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R3_NAME');
  const a = await w.member(ZZ + 'R3NA');
  const name = 'ZZ_BE16_R3_NAME $& $1 $$';
  await w.configure([{ kind: 'member', id: a.id }], { item: { name } });
  await w.pending(ZZ + 'R3NAME', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const res = await w.api.request('GET', '/api/tenant/approval/notifications', { tenant: w.tenant, user: a.id });
  const { items } = await json<{ items: { template: string; body: string | null }[] }>(res);
  const todo = items.find((item) => item.template === 'onboarding_preparation_todo');
  expect(todo?.body).toBe(`请办理入职准备事项「${name}」。`);
});

const childKey = (key: string, id: string) =>
  `be16-prep:${createHash('sha256')
    .update(JSON.stringify([key, id]))
    .digest('hex')}`;
const resultOf = (w: PrepWorld, user: string, key: string, api = w.api) =>
  api.request('GET', `/api/tenant/commands/${key}/result`, { tenant: w.tenant, user });

it('AC-EN-06 P2-2（第 4 轮）受托关系撤销后，批量派生的失败子命令回查 404，不披露任务 ID', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R4_CHILD');
  const [a, b] = [await w.member(ZZ + 'R4A'), await w.member(ZZ + 'R4B')];
  await w.configure([
    { kind: 'member', id: a.id },
    { kind: 'member', id: b.id },
  ]);
  await w.pending(ZZ + 'R4CHILD', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const todos = await mine(a.request);
  const key = randomUUID();
  await json(await batch(a.request, todos, key, {}), 202);
  const child = childKey(key, todos[0]!.id);
  expect(await json(await resultOf(w, a.id, child))).toMatchObject({ businessId: todos[0]!.id });
  expect((await complete(b.request, (await mine(b.request))[0]!)).status).toBe(200);
  const revoked = await resultOf(w, a.id, child);
  expect(revoked.status, await revoked.clone().text()).toBe(404);
});

it('AC-EN-06 P2-2（第 4 轮）撤销准备事项查看权后，单条办理的独立回查 404，不披露任务 ID 与版本', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R4_VIEW');
  const a = await w.member(ZZ + 'R4VA');
  await w.configure([{ kind: 'member', id: a.id }]);
  await w.pending(ZZ + 'R4VIEW', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [todo] = await mine(a.request);
  const key = randomUUID();
  const done = await a.request('POST', `/my/preparations/${todo!.id}/complete`, {
    ifMatch: todo!.revision,
    idempotencyKey: key,
    body: { values: { remark: 'ZZ_BE16_R4' }, businessId: todo!.businessId, businessRevision: todo!.businessRevision },
  });
  expect(done.status, await done.clone().text()).toBe(200);
  expect((await resultOf(w, a.id, key)).status).toBe(200);
  const noView: Authorizer = (request) => request.resource !== PREPARATION;
  const denied = await resultOf(w, a.id, key, tenantApi(w.db, { authorize: noView, clock: () => w.clock.now }));
  expect(denied.status, await denied.clone().text()).toBe(404);
  expect(await denied.text()).not.toContain(todo!.id);
});

it('AC-EN-06 P2-4（第 4 轮）失败审计与子回执同事务：审计写入中断时子回执不落地，续跑后恰好一条审计', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R4_AUDIT');
  const a = await w.member(ZZ + 'R4AA');
  await w.configure([{ kind: 'member', id: a.id }]);
  await w.pending(ZZ + 'R4AUDIT', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [todo] = await mine(a.request);
  const key = randomUUID();
  const send = () =>
    batch(a.request, [{ ...todo!, businessRevision: todo!.businessRevision + 1 }], key, { remark: 'ZZ_BE16_R4' });
  const run = (statement: ReturnType<typeof sql>) => w.db.execute(statement);
  await run(sql`CREATE FUNCTION zz_be16_audit_down() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'ZZ_BE16_AUDIT_DOWN'; END $$`);
  await run(sql`CREATE TRIGGER zz_be16_audit_down BEFORE INSERT ON audit_command_failures
    FOR EACH ROW WHEN (NEW.command_id LIKE 'be16-prep:%') EXECUTE FUNCTION zz_be16_audit_down()`);
  await send();
  await run(sql`DROP TRIGGER zz_be16_audit_down ON audit_command_failures`);
  expect((await json<{ items: { status: string }[] }>(await send(), 202)).items).toMatchObject([{ status: 'failed' }]);
  const audited = await withTenant(w.db, w.tenant, async (tx) =>
    rowsOf<{ n: number }>(
      await tx.execute(sql`SELECT count(*)::int AS n FROM audit_command_failures
        WHERE tenant_id = ${w.tenant} AND command_id LIKE 'be16-prep:%'`),
    ),
  );
  expect(audited[0]!.n).toBe(1);
});

const genderRule = (gender: string) => ({
  conditions: { items: [{ no: 1, field: 'employee.gender', operator: 'eq', value: gender }], expression: '' },
});
/** 走真实人员 PATCH 改性别（准备事项规则按性别匹配）：返回新的员工 revision。 */
const setGender = async (w: PrepWorld, employeeId: string, gender: string, ifMatch: number) => {
  const res = await w.api.request('PATCH', `/api/tenant/personnel/employees/${employeeId}`, {
    tenant: w.tenant,
    user: w.user,
    ifMatch,
    body: { gender },
  });
  return (await json<{ revision: number }>(res)).revision;
};

/** 存储故障让单条办理落作废回执（DEC-956）：返回原键、办理人与任务，供撤权 / 取消后回查。 */
async function voidedSingle(label: string, date = '2026-10-08', facts: { rule?: object; gender?: string } = {}) {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R5_' + label);
  const a = await w.member(ZZ + 'R5' + label);
  await w.configure([{ kind: 'member', id: a.id }], { rule: facts.rule });
  const entry = await w.pending(ZZ + 'R5' + label, date);
  if (facts.gender) await setGender(w, entry.employee.id, facts.gender, 0);
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const [todo] = await mine(a.request);
  const key = randomUUID();
  // 台账写入后抛 5xx：业务、审计与台账一起回滚，再单独落作废回执（F-537，与 AC-F537 同法）
  const faulty = tenantApi(withLedgerFault(w.db, failWith500), { authorize: w.allow, clock: () => w.clock.now });
  const failed = await faulty.request('POST', `${BASE}/my/preparations/${todo!.id}/complete`, {
    tenant: w.tenant,
    user: a.id,
    ifMatch: todo!.revision,
    idempotencyKey: key,
    body: { values: { remark: 'ZZ_BE16_R5' }, businessId: todo!.businessId, businessRevision: todo!.businessRevision },
  });
  expect(failed.status).toBeGreaterThanOrEqual(500);
  // 有查看权且受托仍有效时，作废回执仍如实告知“未执行”，前端据此解锁重提
  expect(await json(await resultOf(w, a.id, key))).toMatchObject({
    status: 'not_executed',
    commandType: expect.any(String),
  });
  return { w, a, entry, key, todo: todo! };
}

it('AC-EN-06 P2-2（第 5 轮）作废的单条办理回执：撤销准备事项查看权后原键回查 404，不披露命令类型与回滚状态', async () => {
  const { w, a, key, todo } = await voidedSingle('VOIDVIEW');
  const noView: Authorizer = (request) => request.resource !== PREPARATION;
  const denied = await resultOf(w, a.id, key, tenantApi(w.db, { authorize: noView, clock: () => w.clock.now }));
  const text = await denied.text();
  expect(denied.status, text).toBe(404);
  for (const leaked of ['not_executed', 'commandType', 'completedAt', todo.id]) expect(text).not.toContain(leaked);
});

it('AC-EN-06 P2-2（第 5 轮）作废的单条办理回执：HR 取消入职后原键回查 404', async () => {
  const { w, a, entry, key } = await voidedSingle('VOIDCANCEL');
  expect((await entryAction(w, entry.recordId, 'cancel', {})).status).toBe(200);
  const denied = await resultOf(w, a.id, key);
  const text = await denied.text();
  expect(denied.status, text).toBe(404);
  expect(text).not.toContain('not_executed');
});

it('AC-EN-06 P2-2（第 5 轮）取消的是别的入职：办理人仍有另一入职的待办时，本入职作废回执同样 404', async () => {
  const { w, a, entry, key } = await voidedSingle('VOIDOTHER');
  await w.pending(ZZ + 'R5VOIDOTHER2', '2026-10-08');
  await w.poll();
  expect(await mine(a.request)).toHaveLength(2);
  expect((await entryAction(w, entry.recordId, 'cancel', {})).status).toBe(200);
  expect(await mine(a.request)).toHaveLength(1);
  expect((await resultOf(w, a.id, key)).status).toBe(404);
});

it('AC-EN-06 P2-12（第 5 轮）批量父回执保留 F-120 摘要契约：真实响应能被前端 parseCommandResult 解析，业务字段为空', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R5_PARENT');
  const a = await w.member(ZZ + 'R5PA');
  await w.configure([{ kind: 'member', id: a.id }]);
  await w.pending(ZZ + 'R5PARENT', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const todos = await mine(a.request);
  const key = randomUUID();
  await json(await batch(a.request, todos, key), 202);
  const res = await resultOf(w, a.id, key);
  const raw = await json<Record<string, unknown>>(res);
  const parsed = parseCommandResult(raw, key);
  expect(parsed).toMatchObject({ commandId: key, status: 'succeeded', businessId: null, revision: null });
  expect(parsed.completedAt).toEqual(expect.any(String));
  const noView: Authorizer = (request) => request.resource !== PREPARATION;
  expect((await resultOf(w, a.id, key, tenantApi(w.db, { authorize: noView, clock: () => w.clock.now }))).status).toBe(
    404,
  );
});

it('AC-EN-02 P2-11 发起失败的退避与催办独立：B 缺直线上级持续发起失败，A 仍按日催办', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R4_URGE');
  const a = await w.member(ZZ + 'R4UA');
  await w.configure([{ kind: 'member', id: a.id }]);
  await w.configure([{ kind: 'direct_manager' }]);
  await w.pending(ZZ + 'R4URGE', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  expect((await failuresOf(w))[0]).toMatchObject({ failures: 1 });
  w.clock.now = new Date('2026-10-06T12:00:00Z');
  await w.poll();
  expect(count(await w.notices(), a.id, 'urge')).toBe(1);
  // 同一轮里催办不改发起的失败次数与重试截止：发起只在自己的作业里记一次（第 2 次失败，退避 4 分钟）
  const [state] = await failuresOf(w);
  expect(state!.failures).toBe(2);
  expect(new Date(state!.retryAt!).toISOString()).toBe('2026-10-06T12:04:00.000Z');
}, 75_000);

/** 办理人原键回查：任务被回收后，响应体必须与从未存在过的键逐字节一致（DEC-1020）。 */
async function expectIndistinguishable(w: PrepWorld, user: string, key: string) {
  const [gone, missing] = [await resultOf(w, user, key), await resultOf(w, user, randomUUID())];
  expect([gone.status, missing.status]).toEqual([404, 404]);
  expect(await gone.text()).toBe(await missing.text());
}

it('AC-EN-06 P2-3 人员资料改了性别：旧失败次数作废，新匹配的规则当轮发下', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R6_FACT');
  const a = await w.member(ZZ + 'R6FA');
  await w.configure([{ kind: 'direct_manager' }]);
  await w.configure([{ kind: 'member', id: a.id }], { rule: genderRule('female') });
  const entry = await w.pending(ZZ + 'R6FACT', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  expect((await failuresOf(w))[0]).toMatchObject({ failures: 1, retryAt: expect.any(String) });
  await setGender(w, entry.employee.id, 'female', 0);
  expect((await failuresOf(w))[0]).toMatchObject({ failures: 0, retryAt: null });
  await w.poll();
  expect(await mine(a.request)).toHaveLength(1);
});

it('AC-EN-06 P2-3 人员资料改性别移出规则范围：原办理人待办被回收，原键回查与不存在的键一致', async () => {
  const { w, a, entry, key } = await voidedSingle('FACTEXIT', '2026-10-08', {
    rule: genderRule('female'),
    gender: 'female',
  });
  expect(await mine(a.request)).toHaveLength(1);
  await setGender(w, entry.employee.id, 'male', 1);
  expect(await mine(a.request)).toHaveLength(0);
  expect((await w.tasks()).map((row) => row.status)).toEqual(['closed']);
  await expectIndistinguishable(w, a.id, key);
});

it('AC-EN-06 P2-3 提前办理入职（入职日在未来）：原办理人待办被回收，入职日不变，原键回查与不存在的键一致', async () => {
  const { w, a, entry, key } = await voidedSingle('FACTDONE');
  expect((await entryAction(w, entry.recordId, 'complete', { probation: false })).status).toBe(200);
  expect(await mine(a.request)).toHaveLength(0);
  expect((await w.tasks()).map((row) => row.status)).toEqual(['closed']);
  const [stage] = await withTenant(w.db, w.tenant, async (tx) =>
    rowsOf<{ state: string; pendingDate: string }>(
      await tx.execute(sql`SELECT state, pending_date::text AS "pendingDate" FROM onboarding_entry_cases
        WHERE tenant_id = ${w.tenant}`),
    ),
  );
  expect(stage).toEqual({ state: 'pending', pendingDate: '2026-10-08' });
  await expectIndistinguishable(w, a.id, key);
});

it.each([200, 499, 600])(
  'AC-CMD-F599 r5 作废行回滚状态 %i 非 5xx：单条 / 批量回查一律 404 且正文与不存在的键相同，合法 5xx 仍 200 未执行',
  async (status) => {
    const { w, a, key } = await voidedSingle(`ST${status}`);
    const [row] = await withTenant(w.db, w.tenant, (tx) =>
      tx
        .select()
        .from(commandLedger)
        .where(and(eq(commandLedger.tenantId, w.tenant), eq(commandLedger.commandId, key))),
    );
    const copyWith = async (commandType: string, body: object) => {
      const commandId = randomUUID();
      await withTenant(w.db, w.tenant, (tx) =>
        tx.insert(commandLedger).values({ ...row!, commandId, commandType, responseBody: body }),
      );
      return commandId;
    };
    const single = row!.responseBody as { ref: string };
    const batchType = 'POST /api/tenant/onboarding/my/preparations/complete-batch';
    const voided = (rollbackHttpStatus: number) => ({ code: 'COMMAND_VOIDED', rollbackHttpStatus });
    const cases = [
      [row!.commandType!, { ...single, rollbackHttpStatus: status }],
      [batchType, voided(status)],
    ] as const;
    for (const [commandType, body] of cases) {
      const [hidden, missing] = [
        await resultOf(w, a.id, await copyWith(commandType, body)),
        await resultOf(w, a.id, randomUUID()),
      ];
      const [hiddenText, missingText] = [await hidden.text(), await missing.text()];
      expect(hidden.status, hiddenText).toBe(404);
      expect(hiddenText).toBe(missingText);
    }
    const valid = await copyWith(batchType, voided(503));
    expect(await json(await resultOf(w, a.id, valid))).toMatchObject({ status: 'not_executed', httpStatus: 503 });
  },
);

it('AC-CMD-F599 r6 作废行 ref 大写（写入端只落小写）：#829 单条回查 404 且正文与不存在的键相同，原行小写仍 200', async () => {
  const { w, a, key } = await voidedSingle('UP');
  const [row] = await withTenant(w.db, w.tenant, (tx) =>
    tx
      .select()
      .from(commandLedger)
      .where(and(eq(commandLedger.tenantId, w.tenant), eq(commandLedger.commandId, key))),
  );
  const commandId = randomUUID();
  const { ref } = row!.responseBody as { ref: string };
  expect(ref).toBe(ref.toLowerCase());
  await withTenant(w.db, w.tenant, (tx) =>
    tx
      .insert(commandLedger)
      .values({ ...row!, commandId, responseBody: { ...(row!.responseBody as object), ref: ref.toUpperCase() } }),
  );
  const [hidden, missing] = [await resultOf(w, a.id, commandId), await resultOf(w, a.id, randomUUID())];
  const [hiddenText, missingText] = [await hidden.text(), await missing.text()];
  expect(hidden.status, hiddenText).toBe(404);
  expect(hiddenText).toBe(missingText);
  expect(await json(await resultOf(w, a.id, key))).toMatchObject({ status: 'not_executed' });
});
