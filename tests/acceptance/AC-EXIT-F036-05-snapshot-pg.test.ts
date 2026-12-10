/**
 * AC-EXIT-F036-05（F-641 第 6 轮 P2-8，DEC-1147、F-036 设计 §6.4）真 PostgreSQL 并发（普通角色 app_owner）：
 * 失败尝试里保存的“完整拦路成员”必须就是门禁当时那一条 SQL 纳入的集合，不得在保存点回滚之后按新快照重查。
 * READ COMMITTED 下同一事务的两条语句各取快照；汇报线（中间主管的当前任职）不在离职事务的锁里，别的连接可以在
 * 门禁之后、写失败尝试之前提交改动，改变办理人的递归汇报范围。
 * 交错：办理人批准迟到离职 → 门禁抛 REBUILD_REQUIRED → 写失败尝试前停住（spy recordActivationAttempt）→
 * 另一连接推迟中间主管的转正（真实 HTTP；主管无部门，不取组织设置锁）并确认没有等锁 → 放行。
 *  ① 范围扩大：门禁时员工不在办理人的汇报范围，只看得到调入部门的一条草稿；推迟后员工进入范围。只看得见门禁未纳入的
 *     调出部门草稿的读者：四处都不给原因。
 *  ② 范围缩小：门禁时员工在汇报范围内（1001 条全可见，截断），样本外是调出部门的一条；推迟后员工移出范围。
 *     只看得见这条样本外成员的读者：四处仍给 REBUILD_REQUIRED。
 */
import './support/exit-gate-enforced.js';
import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as store from '../../apps/api/src/modules/employment/activation-store.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { EMPTY_SCOPE, type ModuleScope, type ScopeTerm } from '../../apps/api/src/modules/permission/scope-types.js';
import { installMissingSeeds } from '../../apps/api/src/seeds/index.js';
import { lateLeaveScene } from './AC-EXIT-F036-05-support.js';
import { settledOrBlocked, withRelease } from './support/pg-interleave.js';

const database = useTestDb();
const EMP = '/api/tenant/employment';
const DAY = '2026-10-10';
type Scene = Awaited<ReturnType<typeof lateLeaveScene>>;

/**
 * 汇报链 员工 → 直线经理 → 中间主管 →（办理人）：中间主管无部门、试用入职，10-01 直接转正；入职与转正两条记录的
 * 直接上级一条是办理人、一条为空。inScopeAtGate 决定 10-10 当前记录（转正）是否挂在办理人下面；推迟转正到 10-20 后
 * 当前记录回到入职那条，归属正好反过来。
 */
async function reportingChain(x: Scene, inScopeAtGate: boolean) {
  const { w } = x;
  const root = x.s.outHead.employeeId;
  await withTenant(w.db, w.tenant.id, (tx) =>
    installMissingSeeds(
      tx,
      { tenantId: w.tenant.id, actorUserId: null, now: new Date(), commandId: `f641-seed-${randomUUID()}` },
      { modules: ['employment-probation'] },
    ),
  );
  const mid = await w.employee('中间主管');
  await w.json(
    await w.request(w.hr.id, 'POST', `${EMP}/employees/${mid.id}/businesses`, {
      ifMatch: mid.revision,
      body: {
        kind: 'hire',
        mode: 'direct',
        effectiveDate: '2020-01-01',
        fields: { employType: 'internal', directManagerId: inScopeAtGate ? null : root },
        probation: true,
        probationMonths: 3,
        loginEmail: `f641-mid-${mid.id.slice(0, 8)}@example.com`,
      },
    }),
    201,
  );
  const revision = async (id: string) =>
    (await w.json<{ revision: number }>(await w.request(w.hr.id, 'GET', `${EMP}/employees/${id}`))).revision;
  const regularization = await w.json<{ id: string }>(
    await w.request(w.hr.id, 'POST', `${EMP}/employees/${mid.id}/businesses`, {
      ifMatch: await revision(mid.id),
      body: {
        kind: 'regularization',
        mode: 'direct',
        effectiveDate: '2026-10-01',
        probationResult: 'normal',
        fields: { directManagerId: inScopeAtGate ? root : null },
      },
    }),
    201,
  );
  const [record] = await withTenant(w.db, w.tenant.id, async (tx) =>
    rowsOf<{ id: string }>(
      await tx.execute(sql`SELECT id::text FROM employment_records
        WHERE tenant_id=${w.tenant.id} AND employee_id=${x.s.manager.employeeId}::uuid`),
    ),
  );
  await w.json(
    await w.request(w.hr.id, 'PATCH', `${EMP}/records/${record!.id}`, {
      ifMatch: (await w.business(record!.id)).revision,
      body: { fields: { directManagerId: mid.id } },
    }),
  );
  const reporting: ScopeTerm = {
    dimension: 'reporting',
    orgIds: [],
    personIds: [],
    personQuery: { kind: 'reporting', tenantId: w.tenant.id, asOf: DAY, managerId: root, mode: 'all_direct' },
  };
  /** 另一连接：推迟中间主管的转正（10-01 → 10-20），提交后 10-10 的当前记录换成入职那条。 */
  const postpone = async () =>
    w.request(w.hr.id, 'POST', `${EMP}/businesses/${regularization.id}/regularization-date`, {
      ifMatch: (await w.business(regularization.id)).revision,
      body: { effectiveDate: '2026-10-20' },
    });
  return { reporting, postpone };
}

/** 办理人的任职范围：汇报范围 + 可选的组织项（只按记录部门命中，不含员工当前任职）。 */
const approverScope = (reporting: ScopeTerm, ...orgIds: string[]): ModuleScope => ({
  ...EMPTY_SCOPE,
  hasDataPermission: true,
  terms: [reporting, ...(orgIds.length ? [{ dimension: 'organization' as const, orgIds, personIds: [] }] : [])],
});

/** 写 REBUILD_REQUIRED 失败尝试之前停住（此时门禁已执行、保存点已回滚、事务未提交），其余调用直接放行。 */
function pauseBeforeFailedAttempt() {
  let entered!: () => void;
  let resume!: () => void;
  const enteredOnce = new Promise<void>((done) => (entered = done));
  const released = new Promise<void>((done) => (resume = done));
  const original = store.recordActivationAttempt;
  vi.spyOn(store, 'recordActivationAttempt').mockImplementation(async (tx, ctx, item, attempt, options) => {
    if (attempt.outcome === 'failed' && attempt.reason === 'REBUILD_REQUIRED') {
      entered();
      await released;
    }
    return original(tx, ctx, item, attempt, options);
  });
  return { enteredOnce, resume };
}

/**
 * 门禁执行后、写失败尝试前，另一连接提交推迟转正；断言它没有等任何锁。
 * withRelease 收束两条请求：断言失败、等待超时或审批没停在门前就返回时，也会放开门并等两条请求结束，不留持锁事务。
 */
async function approveWhilePostponed(x: Scene, postpone: () => Promise<Response>) {
  const gate = pauseBeforeFailedAttempt();
  await withRelease(gate.resume, async ({ track }) => {
    const approving = track(x.approve());
    const early = approving.then(({ status }) => {
      throw new Error(`审批没有停在失败尝试之前就已返回（${status}）`);
    });
    await Promise.race([gate.enteredOnce, early]);
    const postponing = track(postpone());
    expect(await settledOrBlocked(x.w.db, postponing, 1), '推迟转正不应等离职事务的锁').toBe('settled');
    const postponed = await postponing;
    expect(postponed.status, await postponed.clone().text()).toBe(200);
    gate.resume();
    expect((await approving).status).toBe(200);
  });
}

type Activation = { activation?: { failureReason?: string | null; reason?: string | null } | null };
const reasonOf = ({ activation }: Activation) => activation?.failureReason ?? activation?.reason ?? null;

/** 读者的四个公开出口（详情、离职详情、离职列表行、生效待办）里的失败原因。 */
async function reasons(x: Scene) {
  const { generic, exit } = await x.reads();
  expect([generic.status, exit.status]).toEqual([200, 200]);
  const todos = await x.activationTodos();
  const list = await x.read(`${EMP}/exits?view=all`);
  const rows = (list.body as { items: ({ id: string } & Activation)[] }).items.filter(
    (item) => item.id === x.ids.leave,
  );
  return {
    generic: reasonOf(generic.body as Activation),
    exit: reasonOf(exit.body as Activation),
    todos: todos.body.items.map((item) => reasonOf(item as Activation)),
    list: rows.map(reasonOf),
  };
}

const visible = async (x: Scene, id: string) => (await x.read(`${EMP}/businesses/${id}`)).status;

describe.runIf(Boolean(process.env.TEST_DATABASE_URL))(
  'AC-EXIT-F036-05 完整拦路成员取自门禁同一条 SQL，不在回滚后重查（F-641 第 6 轮 P2-8）',
  () => {
    afterEach(() => vi.restoreAllMocks());

    it('范围扩大：门禁后员工进入办理人的汇报范围，只看得见门禁未纳入草稿的读者四处都不给原因', async () => {
      // 区间内两条草稿：调出部门 10-08（门禁时办理人看不见），调入部门 10-09（办理人按组织项看得见）
      const x = await lateLeaveScene(database().db, 'f641s-grow', 'visible', '2026-10-08');
      const inTarget = await x.w.application(x.ids.employee, { departmentId: x.s.to }, { effectiveDate: '2026-10-09' });
      const { reporting, postpone } = await reportingChain(x, false);
      x.scopeAs(approverScope(reporting, x.s.to));
      expect(await visible(x, x.draft!.id)).toBe(404);

      await approveWhilePostponed(x, postpone);
      expect(await visible(x, x.draft!.id), '推迟转正后员工确已进入办理人的汇报范围').toBe(200);

      // 读者只看得见调出部门（离职单本身与 10-08 草稿），看不见门禁纳入的调入部门草稿
      x.restrict(x.s.from);
      expect(await visible(x, x.draft!.id)).toBe(200);
      expect(await visible(x, inTarget.id)).toBe(404);
      expect(await reasons(x)).toEqual({ generic: null, exit: null, todos: [null], list: [null] });
      const [attempt] = await x.failures();
      const detail = attempt!.detail as { blockers: { id: string }[]; members: string[] };
      expect(attempt).toMatchObject({ outcome: 'failed', reason: 'REBUILD_REQUIRED' });
      expect(detail.blockers.map(({ id }) => id)).toEqual([inTarget.id]);
      expect(detail.members).toEqual([inTarget.id]);
    }, 600_000);

    it('范围缩小：门禁后员工移出办理人的汇报范围，看得见门禁纳入的样本外成员的读者四处仍给 REBUILD_REQUIRED', async () => {
      // 1000 条调入部门 10-08 进样本；1 条调出部门 10-09 排第 1001，被截在样本外
      const x = await lateLeaveScene(database().db, 'f641s-shrink', 'hidden', '2026-10-08');
      await x.seed(x.draft!.id, 999, x.s.to);
      const outside = await x.w.application(
        x.ids.employee,
        { departmentId: x.s.from },
        { effectiveDate: '2026-10-09' },
      );
      const { reporting, postpone } = await reportingChain(x, true);
      x.scopeAs(approverScope(reporting));
      expect(await visible(x, outside.id)).toBe(200);

      await approveWhilePostponed(x, postpone);
      expect(await visible(x, outside.id), '推迟转正后员工确已移出办理人的汇报范围').toBe(404);

      x.restrict(x.s.from);
      expect(await reasons(x)).toEqual({
        generic: 'REBUILD_REQUIRED',
        exit: 'REBUILD_REQUIRED',
        todos: ['REBUILD_REQUIRED'],
        list: ['REBUILD_REQUIRED'],
      });
      const [attempt] = await x.failures();
      const detail = attempt!.detail as { truncated: boolean; blockers: { id: string }[]; members: string[] };
      expect(attempt).toMatchObject({ outcome: 'failed', reason: 'REBUILD_REQUIRED' });
      expect(detail.truncated).toBe(true);
      expect(detail.blockers).toHaveLength(1000);
      expect(detail.blockers.map(({ id }) => id)).not.toContain(outside.id);
      expect(detail.members).toHaveLength(1001);
      expect(detail.members.at(-1)).toBe(outside.id);
    }, 600_000);
  },
);
