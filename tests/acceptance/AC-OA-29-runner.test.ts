/**
 * AC-OA-29（R2-T08 §7.2～§7.4、§7.6A、§7.7、§7.8）：执行器经内部入口运行，明细执行器为假执行器。
 * 双进程同租户只有一个执行；组后 / 收尾前崩溃由接管者续跑，不重复、不永久暂停；被接管的旧持有者迟到提交被 fencing 拒绝；
 * 失败分类（业务失败 / 依赖失败 / 可恢复失败满 5 次 / 无执行器 / 范围扩大 / 主体层复核不通过）与暂存行过滤。
 */
import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import type { ExecutionGroup, GroupExecutor } from '../../apps/api/src/modules/org-adjustment/execution-groups.js';
import {
  runOrgAdjustmentSlot,
  runOrgAdjustmentTenant,
  type RunnerOptions,
} from '../../apps/api/src/modules/org-adjustment/execution-runner.js';
import {
  claimOrgAdjustmentRunner,
  fenced,
  FencingLost,
  RUNNER_LEASE_MS,
} from '../../apps/api/src/modules/org-adjustment/runner-lease.js';
import { scheduleOrgAdjustmentExecution } from '../../apps/api/src/modules/org-adjustment/schedule.js';
import { updateOrganization } from '../../apps/api/src/modules/org/write-service.js';
import { orgPeopleWorld, resultRows, TODAY } from './AC-ORG-people-support.js';
import {
  adjustmentState,
  executionAudits,
  fakeExecutors,
  itemResults,
  seedAdjustment,
  seedItem,
  tableRows,
} from './support/org-adjustment-execution.js';

const testDb = useTestDb();
const crash = new Error('模拟进程崩溃');

async function runnerWorld(label: string) {
  const db = testDb().db;
  const w = await orgPeopleWorld(db, label);
  let now = new Date(`${TODAY}T02:00:00.000Z`);
  const clock = () => now;
  const advance = (ms = RUNNER_LEASE_MS + 60_000) => (now = new Date(now.getTime() + ms));
  const tenant = { id: w.tenant.id, timezone: w.tenant.timezone };
  const run = (holderToken: string, options: RunnerOptions = {}) =>
    runOrgAdjustmentTenant(db, tenant, clock, { holderToken, ...options });
  const schedule = (adjustmentId: string) =>
    withTenant(db, tenant.id, (tx) =>
      scheduleOrgAdjustmentExecution(
        tx,
        { tenantId: tenant.id, userId: w.user.id, timezone: tenant.timezone, now, commandId: randomUUID() },
        adjustmentId,
      ),
    );
  /** 已排期的单：每个目标组织一条“变更”明细（无任职联动），返回单与各组 ID。 */
  async function scheduledAdjustment(targets: readonly string[], approvedAt?: string) {
    const adjustment = await seedAdjustment(db, tenant.id, {
      createdBy: w.user.id,
      subjectOrgId: targets[0]!,
      effectiveDate: TODAY,
      approvedAt,
    });
    const groups: string[] = [];
    for (const [index, targetOrgId] of targets.entries())
      groups.push(await seedItem(db, tenant.id, adjustment.id, { seq: index + 1, target_org_id: targetOrgId }));
    await schedule(adjustment.id);
    return { adjustment, groups };
  }
  const state = (id: string) => adjustmentState(db, tenant.id, id);
  const pauses = (id: string) => tableRows<{ org_id: string }>(db, tenant.id, 'org_adjustment_pauses', id);
  return { w, db, tenant, clock, advance, run, schedule, scheduledAdjustment, state, pauses };
}

const countOf = (actions: readonly string[], action: string) => actions.filter((a) => a === action).length;

describe('AC-OA-29 执行权与崩溃恢复', () => {
  it('双进程同租户同时领取：只有一个执行，每组只执行一次', async () => {
    const world = await runnerWorld('oa29-dual');
    const o1 = await world.w.org('组织一');
    const o2 = await world.w.org('组织二');
    const { adjustment, groups } = await world.scheduledAdjustment([o1.id, o2.id]);
    const a = fakeExecutors();
    const b = fakeExecutors();
    const results = await Promise.all([
      world.run('process-a', { executors: a.executors }),
      world.run('process-b', { executors: b.executors }),
    ]);
    expect(results.filter((r) => r.claimed)).toHaveLength(1);
    expect([...a.calls, ...b.calls]).toEqual(groups);
    expect((await world.state(adjustment.id)).execution_status).toBe(2);
    const actions = (await executionAudits(world.db, world.tenant.id, adjustment.id)).map((row) => row.action);
    expect(countOf(actions, 'org-adjustment.execution.started')).toBe(1);
    expect(countOf(actions, 'org-adjustment.execution.completed')).toBe(1);
  });

  it('组后崩溃、收尾前崩溃：租约过期后接管续跑，已完成组不重做，收尾补齐并解除暂停', async () => {
    const world = await runnerWorld('oa29-crash');
    const o1 = await world.w.org('组织一');
    const o2 = await world.w.org('组织二');
    const { adjustment, groups } = await world.scheduledAdjustment([o1.id, o2.id]);
    const first = fakeExecutors();
    const crashAfterFirst = (group: ExecutionGroup) => {
      if (group.id === groups[0]) throw crash;
    };
    await expect(
      world.run('process-a', { executors: first.executors, hooks: { afterGroup: crashAfterFirst } }),
    ).rejects.toBe(crash);
    expect(first.calls).toEqual([groups[0]]);
    expect((await world.state(adjustment.id)).execution_status, '执行中').toBe(3);
    expect((await world.pauses(adjustment.id)).map((p) => p.org_id).sort()).toEqual([o1.id, o2.id].sort());
    expect(await world.run('process-b'), '租约未过期：其他进程领不到').toEqual({ claimed: false, completed: [] });

    world.advance();
    const second = fakeExecutors();
    const crashBeforeFinalize = () => {
      throw crash;
    };
    await expect(
      world.run('process-b', { executors: second.executors, hooks: { beforeFinalize: crashBeforeFinalize } }),
    ).rejects.toBe(crash);
    expect(second.calls, '组一已提交，不重做').toEqual([groups[1]]);
    expect(await world.pauses(adjustment.id), '收尾前崩溃：暂停仍在').toHaveLength(2);

    world.advance();
    const third = fakeExecutors();
    expect(await world.run('process-c', { executors: third.executors })).toEqual({
      claimed: true,
      completed: [adjustment.id],
    });
    expect(third.calls).toEqual([]);
    expect(await world.pauses(adjustment.id), '接管后补收尾、暂停解除').toEqual([]);
    expect(await world.state(adjustment.id)).toMatchObject({
      execution_status: 2,
      state: 'done',
      success_count: 2,
      failure_count: 0,
      execution_note: '成功执行2个调整，失败0个调整',
    });
    const audits = await executionAudits(world.db, world.tenant.id, adjustment.id);
    const actions = audits.map((row) => row.action);
    expect(countOf(actions, 'org-adjustment.execution.takeover')).toBe(2);
    expect(countOf(actions, 'org-adjustment.execution.group.succeeded')).toBe(2);
    expect(countOf(actions, 'org-adjustment.execution.completed')).toBe(1);
    const system = audits.filter((row) => row.action !== 'org-adjustment.execution.scheduled');
    expect(
      system.every((row) => row.actor_user_id === null && row.after.trigger === `org-adjustment:${adjustment.id}`),
    ).toBe(true);
  });

  it('被接管的旧持有者迟到提交被 fencing 拒绝，新持有者续跑', async () => {
    const world = await runnerWorld('oa29-fencing');
    const o1 = await world.w.org('组织一');
    const o2 = await world.w.org('组织二');
    const { adjustment, groups } = await world.scheduledAdjustment([o1.id, o2.id]);
    const a = fakeExecutors();
    const takeOver = async () => {
      world.advance();
      expect(await claimOrgAdjustmentRunner(world.db, world.tenant.id, 'process-b', world.clock)).not.toBeNull();
    };
    expect(await world.run('process-a', { executors: a.executors, hooks: { afterGroup: takeOver } })).toEqual({
      claimed: true,
      completed: [],
      stopped: 'fencing',
    });
    expect(a.calls).toEqual([groups[0]]);
    const audits = await executionAudits(world.db, world.tenant.id, adjustment.id);
    const started = audits.find((row) => row.action === 'org-adjustment.execution.started')!;
    const oldLease = {
      tenantId: world.tenant.id,
      token: 'process-a',
      fencingNo: started.after.fencingNo as number,
      leaseMs: RUNNER_LEASE_MS,
      clock: world.clock,
    };
    const late = fenced(world.db, oldLease, (tx) =>
      tx.execute(sql`UPDATE org_adjustments SET subject='迟到写入' WHERE id=${adjustment.id}`),
    );
    await expect(late).rejects.toBeInstanceOf(FencingLost);
    const [head] = await withTenant(world.db, world.tenant.id, async (tx) =>
      resultRows<{ subject: string }>(
        await tx.execute(sql`SELECT subject FROM org_adjustments
        WHERE tenant_id=${world.tenant.id} AND id=${adjustment.id}`),
      ),
    );
    expect(head!.subject).toBe('合成调整');

    const b = fakeExecutors();
    expect((await world.run('process-b', { executors: b.executors })).completed).toEqual([adjustment.id]);
    expect([...a.calls, ...b.calls], '不乱序、不重复').toEqual(groups);
    expect(await world.pauses(adjustment.id)).toEqual([]);
  });
});

describe('AC-OA-29 失败分类与暂存过滤', () => {
  it('业务失败 / 依赖失败 / 可恢复失败满 5 次 / 无执行器；暂存行及其连带行不执行、不计数', async () => {
    const world = await runnerWorld('oa29-failures');
    const [o1, o2, o3, o4] = [
      await world.w.org('瞬时故障组织'),
      await world.w.org('新增上级'),
      await world.w.org('待停用'),
      await world.w.org('正常变更'),
    ];
    const staged = await world.w.org('暂存停用');
    const stagedChild = await world.w.org('暂存连带', staged.id);
    const { db, tenant } = world;
    const adjustment = await seedAdjustment(db, tenant.id, {
      createdBy: world.w.user.id,
      subjectOrgId: o1.id,
      effectiveDate: TODAY,
    });
    const item = (over: Record<string, unknown>) => seedItem(db, tenant.id, adjustment.id, over);
    const flaky = await item({ seq: 1, target_org_id: o1.id });
    const created = await item({ seq: 2, adjust_type: 1, parent_org_id: o2.id, name: '重名新组织' });
    const dependent = await item({ seq: 3, adjust_type: 1, parent_item_id: created, name: '其下级' });
    const deactivate = await item({ seq: 4, adjust_type: 3, target_org_id: o3.id });
    const ok = await item({ seq: 5, target_org_id: o4.id });
    const stagedRow = await item({ seq: 6, adjust_type: 3, target_org_id: staged.id, is_staged: true });
    const cascaded = await item({
      seq: 7,
      adjust_type: 3,
      target_org_id: stagedChild.id,
      cascaded_from_item_id: stagedRow,
    });
    await world.schedule(adjustment.id);
    const scope = await tableRows<{ org_id: string }>(db, tenant.id, 'org_adjustment_scope_orgs', adjustment.id);
    expect(scope.map((row) => row.org_id)).not.toContain(staged.id);
    expect(scope.map((row) => row.org_id)).not.toContain(stagedChild.id);

    const { calls, executors } = fakeExecutors((group) => {
      if (group.id === flaky) throw new Error('数据库连接中断');
      if (group.id === created) throw new AppError('VALIDATION_FAILED', '组织名称重复', { reason: 'NAME_DUPLICATED' });
    });
    const { 1: create, 2: change } = executors;
    for (let attempt = 1; attempt < 5; attempt++)
      expect(await world.run('process-a', { executors: { 1: create, 2: change } }), `第 ${attempt} 次`).toEqual({
        claimed: true,
        completed: [],
        stopped: 'retry',
      });
    expect((await world.run('process-a', { executors: { 1: create, 2: change } })).completed).toEqual([adjustment.id]);
    expect(calls.filter((id) => id === flaky)).toHaveLength(5);
    expect(
      calls.filter((id) => id === created),
      '业务失败不重试',
    ).toHaveLength(1);
    expect(calls).not.toContain(dependent);

    const results = await itemResults(db, tenant.id, adjustment.id);
    const reasonOf = (id: string) => [results.get(id)!.execution_result, results.get(id)!.execution_reason];
    expect(reasonOf(created)).toEqual([2, 'NAME_DUPLICATED']);
    expect(reasonOf(dependent)).toEqual([2, 'DEPENDENCY_FAILED']);
    expect(reasonOf(flaky)).toEqual([2, 'EXECUTION_ERROR']);
    expect(reasonOf(deactivate)).toEqual([2, 'EXECUTOR_NOT_AVAILABLE']);
    expect(reasonOf(ok)).toEqual([1, null]);
    for (const id of [stagedRow, cascaded])
      expect(results.get(id)).toMatchObject({ execution_result: null, exec_phase: 0 });
    const attempts = await tableRows<{ attempts: number }>(
      db,
      tenant.id,
      'org_adjustment_group_attempts',
      adjustment.id,
    );
    expect(attempts.map((row) => row.attempts)).toEqual([5]);
    expect(await world.state(adjustment.id)).toMatchObject({
      execution_status: 2,
      success_count: 1,
      failure_count: 4,
      execution_note: '成功执行1个调整，失败4个调整',
    });
    expect(await world.pauses(adjustment.id), '不永久暂停').toEqual([]);
  });

  it('执行开始复核：审批后范围扩大的组记 SCOPE_CHANGED、不暂停；主体层复核不通过记 APPLICANT_OUT_OF_SCOPE', async () => {
    const world = await runnerWorld('oa29-recheck');
    const target = await world.w.org('停用目标');
    await world.w.org('原有下级', target.id);
    const other = await world.w.org('其他变更');
    const denied = await world.w.org('无权组织');
    const { db, tenant } = world;
    const adjustment = await seedAdjustment(db, tenant.id, {
      createdBy: world.w.user.id,
      subjectOrgId: target.id,
      effectiveDate: TODAY,
    });
    const widened = await seedItem(db, tenant.id, adjustment.id, { seq: 1, adjust_type: 3, target_org_id: target.id });
    const kept = await seedItem(db, tenant.id, adjustment.id, { seq: 2, target_org_id: other.id });
    await world.schedule(adjustment.id);
    const outOfScope = await world.scheduledAdjustment([denied.id], '2026-09-30T01:00:00.000Z');
    await world.w.org('审批后新增下级', target.id);

    const { calls, executors } = fakeExecutors();
    const subjectCheck: RunnerOptions['subjectCheck'] = async (_tx, head) => head.id !== outOfScope.adjustment.id;
    const result = await world.run('process-a', { executors, subjectCheck });
    expect(result.completed).toEqual([adjustment.id, outOfScope.adjustment.id]);
    expect(calls).toEqual([kept]);
    const results = await itemResults(db, tenant.id, adjustment.id);
    expect(results.get(widened)).toMatchObject({ execution_result: 2, execution_reason: 'SCOPE_CHANGED' });
    expect(results.get(kept)).toMatchObject({ execution_result: 1 });
    const started = (await executionAudits(db, tenant.id, adjustment.id)).find((row) =>
      row.action.endsWith('.started'),
    );
    expect(started!.after.pausedOrgIds, '范围扩大的组不纳入暂停').toEqual([other.id]);
    const denials = await itemResults(db, tenant.id, outOfScope.adjustment.id);
    expect([...denials.values()].map((row) => row.execution_reason)).toEqual(['APPLICANT_OUT_OF_SCOPE']);
  });
});

describe('AC-OA-29 定时槽入口', () => {
  it('没有未完成执行队列的租户不领执行权；有到期单时同一槽内执行完成', async () => {
    const world = await runnerWorld('oa29-slot');
    const { db, tenant } = world;
    const runners = () =>
      withTenant(db, tenant.id, async (tx) =>
        resultRows<{ fencing_no: string }>(
          await tx.execute(sql`SELECT fencing_no::text FROM org_adjustment_tenant_runners
            WHERE tenant_id=${tenant.id}`),
        ),
      );
    const errors: unknown[] = [];
    const { calls, executors } = fakeExecutors();
    const slot = () =>
      runOrgAdjustmentSlot(db, world.clock, (error) => errors.push(error), { holderToken: 'process-a', executors });
    await slot();
    expect(await runners(), '无待执行单时不写执行权行').toEqual([]);

    const target = await world.w.org('定时槽组织');
    const { adjustment, groups } = await world.scheduledAdjustment([target.id]);
    await slot();
    expect(errors).toEqual([]);
    expect(calls).toEqual(expect.arrayContaining(groups));
    expect(await world.state(adjustment.id)).toMatchObject({ execution_status: 2, state: 'done' });
  });
});

describe('AC-OA-29 变更组顺序：按生效日完整新树', () => {
  it('新树里有未变更的中间组织时仍先移出再挂入：根→A→B→P，A 挂 P、B 移根，序号 A 在前 → B→A，两组成功', async () => {
    const world = await runnerWorld('oa29-topology');
    const { db, tenant, w } = world;
    const a = await w.org('A');
    const b = await w.org('B', a.id);
    const p = await w.org('P', b.id);
    const adjustment = await seedAdjustment(db, tenant.id, {
      createdBy: w.user.id,
      subjectOrgId: a.id,
      effectiveDate: TODAY,
    });
    const move = (seq: number, target: string, parent: string) =>
      seedItem(db, tenant.id, adjustment.id, {
        seq,
        target_org_id: target,
        parent_org_id: parent,
        add_employment: false,
      });
    const toP = await move(1, a.id, p.id);
    const toRoot = await move(2, b.id, tenant.id);
    await world.schedule(adjustment.id);

    // 真实组织写入口：顺序错了会被“组织层级不得形成循环”拒绝。
    const order: string[] = [];
    const executor: GroupExecutor = async (tx, { group }) => {
      if (group.lead.adjustType !== 2) throw new Error('此夹具只接收组织变更组');
      order.push(group.id);
      const [object] = resultRows<{ revision: number }>(
        await tx.execute(sql`SELECT revision FROM org_objects
          WHERE tenant_id=${tenant.id} AND id=${group.lead.targetOrgId}`),
      );
      const context = {
        tenantId: tenant.id,
        userId: w.user.id,
        timezone: tenant.timezone,
        now: world.clock(),
        commandId: randomUUID(),
        expectedRevision: object!.revision,
        orgAdjustmentId: adjustment.id,
        rootName: w.tenant.name,
      };
      const body = { effectiveDate: TODAY, parents: { admin: { parentId: group.lead.parentOrgId! } } };
      await updateOrganization(tx, context, group.lead.targetOrgId!, { ...body, addEmployment: false });
      return 'done';
    };
    await world.run('process-a', { executors: { 2: executor } });

    expect(order, '先 B（移根）后 A（挂入 P）').toEqual([toRoot, toP]);
    const results = await itemResults(db, tenant.id, adjustment.id);
    expect([results.get(toP)?.execution_result, results.get(toRoot)?.execution_result]).toEqual([1, 1]);
    expect(await world.state(adjustment.id)).toMatchObject({ success_count: 2, failure_count: 0 });
  });
});

describe('AC-OA-29 提交结果未知', () => {
  it('第五次提交已落库但回执丢失：恢复时复读组终态，保留成功，不累计第五次失败、不记 EXECUTION_ERROR', async () => {
    const world = await runnerWorld('oa29-unknown-commit');
    const { db, tenant, w } = world;
    const a = await w.org('A');
    const { adjustment, groups } = await world.scheduledAdjustment([a.id]);
    let loseReceipt = false;
    // 事务已提交，调用方却收到错误：与“提交后连接断开、结果未知”同形。
    const flaky = new Proxy(db, {
      get(target, key, receiver) {
        if (key !== 'transaction') return Reflect.get(target, key, receiver);
        return async (...args: unknown[]) => {
          const out = await (target.transaction as (...a: unknown[]) => Promise<unknown>)(...args);
          if (!loseReceipt) return out;
          loseReceipt = false;
          throw new Error('提交回执丢失');
        };
      },
    });
    let calls = 0;
    const executor: GroupExecutor = async (tx) => {
      if (++calls < 5) throw new Error('数据库连接中断');
      const context = {
        tenantId: tenant.id,
        userId: w.user.id,
        timezone: tenant.timezone,
        now: world.clock(),
        commandId: randomUUID(),
        expectedRevision: a.revision,
        orgAdjustmentId: adjustment.id,
        rootName: w.tenant.name,
      };
      await updateOrganization(tx, context, a.id, { effectiveDate: TODAY, name: 'A已实际改名', addEmployment: false });
      loseReceipt = true;
      return 'done';
    };
    const results = [];
    for (let attempt = 1; attempt <= 5; attempt++)
      results.push(
        await runOrgAdjustmentTenant(flaky, world.tenant, world.clock, {
          holderToken: 'p',
          executors: { 2: executor },
        }),
      );

    expect(results[4]).toEqual({ claimed: true, completed: [adjustment.id] });
    expect((await w.orgsAt(TODAY)).get(a.id)?.name, '第五次事务已提交').toBe('A已实际改名');
    expect((await itemResults(db, tenant.id, adjustment.id)).get(groups[0]!)).toMatchObject({
      execution_result: 1,
      execution_reason: null,
    });
    expect(await world.state(adjustment.id)).toMatchObject({ execution_status: 2, success_count: 1, failure_count: 0 });
    const attempts = await tableRows<{ attempts: number }>(
      db,
      tenant.id,
      'org_adjustment_group_attempts',
      adjustment.id,
    );
    expect(
      attempts.map((row) => row.attempts),
      '已成功的组不再累计第五次',
    ).toEqual([4]);
    expect(await world.pauses(adjustment.id)).toEqual([]);
  });
});

/** 事务照常提交，但下一次提交后调用方收到错误：与“提交后连接断开、结果未知”同形（F-353）。 */
function receiptLosingDb(db: ReturnType<typeof testDb>['db']) {
  let armed = false;
  const proxy = new Proxy(db, {
    get(target, key, receiver) {
      if (key !== 'transaction') return Reflect.get(target, key, receiver);
      return async (...args: unknown[]) => {
        const out = await (target.transaction as (...a: unknown[]) => Promise<unknown>)(...args);
        if (!armed) return out;
        armed = false;
        throw new Error('计次提交回执丢失');
      };
    },
  });
  return { db: proxy, loseNextReceipt: () => (armed = true) };
}

/**
 * 执行审计时间线：同一执行刻内多条审计共用一个 occurred_at（运行器时钟），刻内先后无法按时间区分，
 * 因此每刻的时钟前移 1 秒，按 occurred_at 分刻；刻内的动作按集合比较（F-409②）。
 */
async function auditTicks(world: Awaited<ReturnType<typeof runnerWorld>>, adjustmentId: string) {
  const rows = await withTenant(world.db, world.tenant.id, async (tx) =>
    resultRows<{ action: string; attempts: number | null; at: string }>(
      await tx.execute(sql`SELECT replace(action, 'org-adjustment.execution.', '') AS action,
          (after->>'attempts')::int AS attempts, occurred_at::text AS at
        FROM audit_events WHERE tenant_id=${world.tenant.id} AND object_id=${adjustmentId}
          AND action LIKE 'org-adjustment.execution.%' AND action<>'org-adjustment.execution.scheduled'
        ORDER BY occurred_at, id`),
    ),
  );
  const ticks = new Map<string, string[]>();
  for (const row of rows) {
    const label = row.attempts === null ? row.action : `${row.action}#${row.attempts}`;
    ticks.set(row.at, [...(ticks.get(row.at) ?? []), label].sort());
  }
  return [...ticks.values()];
}

describe('AC-OA-29 失败计次提交结果未知（F-353）', () => {
  /** 每次执行都抛可恢复错误；第 loseAt 次执行后的那次提交（计次事务）回执丢失。 */
  async function countingWorld(label: string, loseAt: number) {
    const world = await runnerWorld(label);
    const a = await world.w.org('A');
    const { adjustment, groups } = await world.scheduledAdjustment([a.id]);
    const flaky = receiptLosingDb(world.db);
    let calls = 0;
    const executor: GroupExecutor = () => {
      // 执行器事务自身回滚，不消耗“丢回执”；紧随其后提交的是计次事务。
      if (++calls === loseAt) flaky.loseNextReceipt();
      throw new Error('数据库连接中断');
    };
    const run = () => {
      world.advance(1000);
      return runOrgAdjustmentTenant(flaky.db, world.tenant, world.clock, {
        holderToken: 'p',
        executors: { 2: executor },
      });
    };
    const attempts = async () =>
      (
        await tableRows<{ attempts: number }>(world.db, world.tenant.id, 'org_adjustment_group_attempts', adjustment.id)
      ).map((row) => row.attempts);
    return { world, adjustment, group: groups[0]!, run, attempts, calls: () => calls };
  }

  it('第 5 次计次已提交但回执丢失：下一刻不再执行第 6 次，组以 EXECUTION_ERROR 收尾、解除暂停', async () => {
    const { world, adjustment, group, run, attempts, calls } = await countingWorld('oa29-count-ack-max', 5);
    for (let attempt = 1; attempt < 5; attempt++) expect((await run()).stopped, `第 ${attempt} 次`).toBe('retry');
    await expect(run()).rejects.toThrow('计次提交回执丢失');
    expect(await attempts(), '第 5 次计次已落库').toEqual([5]);

    expect(await run()).toEqual({ claimed: true, completed: [adjustment.id] });
    expect(calls(), '计满 5 次后不得再执行').toBe(5);
    expect((await itemResults(world.db, world.tenant.id, adjustment.id)).get(group)).toMatchObject({
      execution_result: 2,
      execution_reason: 'EXECUTION_ERROR',
      exec_phase: 2,
    });
    expect(await world.state(adjustment.id)).toMatchObject({ execution_status: 2, success_count: 0, failure_count: 1 });
    expect(await attempts()).toEqual([5]);
    expect(await world.pauses(adjustment.id), '不永久暂停').toEqual([]);
    expect(await auditTicks(world, adjustment.id), '5 次计次各一条，第 5 次与失败收尾同刻（同一事务）').toEqual([
      ['group.retry#1', 'started'],
      ['group.retry#2', 'takeover'],
      ['group.retry#3', 'takeover'],
      ['group.retry#4', 'takeover'],
      ['group.failed', 'group.retry#5', 'takeover'],
      ['completed', 'takeover'],
    ]);
  });

  it('对照：未计满时计次回执丢失，下一刻仍重试，执行总次数仍为 5 后记 EXECUTION_ERROR', async () => {
    const { world, adjustment, group, run, attempts, calls } = await countingWorld('oa29-count-ack-below', 3);
    for (let attempt = 1; attempt < 3; attempt++) expect((await run()).stopped, `第 ${attempt} 次`).toBe('retry');
    await expect(run()).rejects.toThrow('计次提交回执丢失');
    expect(await attempts()).toEqual([3]);

    expect((await run()).stopped, '回执丢失后仍可重试').toBe('retry');
    expect([calls(), ...(await attempts())]).toEqual([4, 4]);
    expect(await run()).toEqual({ claimed: true, completed: [adjustment.id] });
    expect(calls()).toBe(5);
    expect((await itemResults(world.db, world.tenant.id, adjustment.id)).get(group)).toMatchObject({
      execution_result: 2,
      execution_reason: 'EXECUTION_ERROR',
    });
    expect(await world.state(adjustment.id)).toMatchObject({ success_count: 0, failure_count: 1 });
    // 3 次回执丢失只丢回执，不重复计次：共 5 条 retry（#1～#5）+ 1 条 failed，failed 与第 5 次同事务。
    expect(await auditTicks(world, adjustment.id)).toEqual([
      ['group.retry#1', 'started'],
      ['group.retry#2', 'takeover'],
      ['group.retry#3', 'takeover'],
      ['group.retry#4', 'takeover'],
      ['completed', 'group.failed', 'group.retry#5', 'takeover'],
    ]);
  });
});

/**
 * 分页执行的步间提交回执（F-409）。executor 每页把 employment_done +1 并返回 'pending'，满 pages 页后 'done'；
 * 页进度与本页写入同一事务提交，所以“进度已前进”即“该页已落库”。
 * 第 armAt 页的执行事务按 mode 出事：lose = 已提交但调用方收到错误；rollback = 回调跑完后提交失败、整页回滚；
 * lose-blind = 已提交且紧随的复核事务也失败（无法判定）。
 */
describe('AC-OA-29 分页中间页提交回执丢失（F-409）', () => {
  type Mode = 'lose' | 'rollback' | 'lose-blind';
  async function pagedWorld(label: string, mode: Mode, armAt = 2, repeat = 1) {
    const world = await runnerWorld(label);
    const a = await world.w.org('A');
    const { adjustment, groups } = await world.scheduledAdjustment([a.id]);
    const flags = { lose: false, rollback: false, blockNext: 0 };
    const flaky = new Proxy(world.db, {
      get(target, key, receiver) {
        if (key !== 'transaction') return Reflect.get(target, key, receiver);
        return async (callback: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
          if (flags.blockNext > 0) {
            flags.blockNext--;
            throw new Error('数据库连接已断开');
          }
          const guarded = async (tx: unknown) => {
            const out = await callback(tx);
            if (flags.rollback) {
              flags.rollback = false;
              throw new Error('提交失败，整页回滚');
            }
            return out;
          };
          const out = await (target.transaction as (...a: unknown[]) => Promise<unknown>)(guarded, ...rest);
          if (!flags.lose) return out;
          flags.lose = false;
          throw new Error('提交回执丢失');
        };
      },
    });
    const pages = 3;
    const seen: number[] = [];
    let armed = 0;
    /** held = 员工行锁被 HR 事务占着：第 2 页起执行器遇忙返回 'busy'（未写任何页进度），且该步提交后回执丢失。 */
    const employeeLock = { held: false };
    const executor: GroupExecutor = async (tx, { group }) => {
      const [row] = resultRows<{ employment_done: number }>(
        await tx.execute(sql`SELECT employment_done FROM org_adjustment_org_items
          WHERE tenant_id=${world.tenant.id} AND id=${group.id}::uuid`),
      );
      const done = row!.employment_done;
      seen.push(done);
      if (employeeLock.held && done >= 1) {
        flags.lose = true;
        return 'busy';
      }
      if (done >= pages) return 'done';
      await tx.execute(sql`UPDATE org_adjustment_org_items SET employment_done=employment_done+1
        WHERE tenant_id=${world.tenant.id} AND id=${group.id}::uuid`);
      if (done + 1 === armAt && armed < repeat) {
        armed++;
        if (mode === 'rollback') flags.rollback = true;
        else flags.lose = true;
        if (mode === 'lose-blind') flags.blockNext = 1;
      }
      return 'pending';
    };
    const run = () => {
      world.advance(1000);
      return runOrgAdjustmentTenant(flaky, world.tenant, world.clock, { holderToken: 'p', executors: { 2: executor } });
    };
    const attempts = async () =>
      (
        await tableRows<{ attempts: number }>(world.db, world.tenant.id, 'org_adjustment_group_attempts', adjustment.id)
      ).map((row) => row.attempts);
    const progress = async () =>
      (
        await tableRows<{ employment_done: number }>(
          world.db,
          world.tenant.id,
          'org_adjustment_org_items',
          adjustment.id,
        )
      )
        .map((row) => row.employment_done)
        .join();
    const actions = async () =>
      (await executionAudits(world.db, world.tenant.id, adjustment.id)).map((row) =>
        row.action.replace('org-adjustment.execution.', ''),
      );
    return { world, adjustment, group: groups[0]!, run, attempts, progress, actions, seen, employeeLock };
  }

  it('中间页已落库但回执丢失：重查进度已前进，按成功续跑，同一刻跑完，不计失败、不重复写页', async () => {
    const { world, adjustment, group, run, attempts, progress, actions, seen } = await pagedWorld(
      'oa29-page-lost',
      'lose',
    );
    expect(await run()).toEqual({ claimed: true, completed: [adjustment.id] });
    expect(seen, '第 2 页只执行一次，其后接第 3 页与收尾').toEqual([0, 1, 2, 3]);
    expect(await progress(), '三页各写一次').toBe('3');
    expect(await attempts(), '回执丢失不是失败：不计次').toEqual([]);
    expect(await actions()).not.toContain('group.retry');
    expect((await itemResults(world.db, world.tenant.id, adjustment.id)).get(group)).toMatchObject({
      execution_result: 1,
      exec_phase: 2,
    });
    expect(await world.state(adjustment.id)).toMatchObject({ execution_status: 2, success_count: 1, failure_count: 0 });
    expect(await world.pauses(adjustment.id)).toEqual([]);
  });

  it('遇忙（员工锁被占）且该步提交后回执丢失：保留 busy，连续多轮不计次、不写失败，释放后续跑成功', async () => {
    const { world, adjustment, group, run, attempts, progress, actions, seen, employeeLock } = await pagedWorld(
      'oa29-busy-lost',
      'lose',
      99, // 不触发页回执丢失；丢回执只由遇忙那一步注入
    );
    employeeLock.held = true;
    // 6 > MAX_GROUP_ATTEMPTS：若把丢回执当回滚计次，第 5 轮就会写 EXECUTION_ERROR
    for (let round = 1; round <= 6; round++) expect((await run()).stopped, `第 ${round} 轮`).toBe('busy');
    expect(await attempts(), '遇忙不是失败：不计次').toEqual([]);
    expect(await progress(), '遇忙时没有写页，进度停在第 1 页').toBe('1');
    expect(await actions()).not.toContain('group.retry');
    expect((await itemResults(world.db, world.tenant.id, adjustment.id)).get(group)).toMatchObject({
      execution_result: null,
      execution_reason: null,
    });
    expect(await world.state(adjustment.id)).toMatchObject({ failure_count: 0 });

    employeeLock.held = false;
    expect(await run()).toEqual({ claimed: true, completed: [adjustment.id] });
    expect(await progress(), '释放后从第 2 页续跑到第 3 页').toBe('3');
    expect(seen.at(-1)).toBe(3);
    expect(await attempts()).toEqual([]);
    expect((await itemResults(world.db, world.tenant.id, adjustment.id)).get(group)).toMatchObject({
      execution_result: 1,
      exec_phase: 2,
    });
    expect(await world.state(adjustment.id)).toMatchObject({ execution_status: 2, success_count: 1, failure_count: 0 });
    expect(await world.pauses(adjustment.id)).toEqual([]);
  });

  it('中间页回执丢失且未落库（提交回滚）：按既有重试计次，下一刻重做该页后成功', async () => {
    const { world, adjustment, run, attempts, progress, actions, seen } = await pagedWorld(
      'oa29-page-rollback',
      'rollback',
    );
    expect((await run()).stopped).toBe('retry');
    expect(await progress(), '第 2 页已回滚').toBe('1');
    expect(await attempts()).toEqual([1]);
    expect(await run()).toEqual({ claimed: true, completed: [adjustment.id] });
    expect(seen, '第 2 页重做一次').toEqual([0, 1, 1, 2, 3]);
    expect(await progress()).toBe('3');
    expect(await attempts(), '§7.7“连续 5 次”：重做的页提交成功即清零').toEqual([0]);
    expect((await actions()).filter((action) => action === 'group.retry')).toHaveLength(1);
    expect(await world.state(adjustment.id)).toMatchObject({ success_count: 1, failure_count: 0 });
  });

  it('中间页每次都回滚：按既有上限 5 次记 EXECUTION_ERROR，不因回执判定多算或少算', async () => {
    const { world, adjustment, group, run, attempts, seen } = await pagedWorld('oa29-page-cap', 'rollback', 2, 99);
    for (let tick = 1; tick < 5; tick++) expect((await run()).stopped, `第 ${tick} 刻`).toBe('retry');
    expect(await run()).toEqual({ claimed: true, completed: [adjustment.id] });
    expect(seen, '第 1 页一次 + 第 2 页 5 次').toEqual([0, 1, 1, 1, 1, 1]);
    expect(await attempts()).toEqual([5]);
    expect((await itemResults(world.db, world.tenant.id, adjustment.id)).get(group)).toMatchObject({
      execution_result: 2,
      execution_reason: 'EXECUTION_ERROR',
    });
  });

  it('中间页回执丢失且无法判定落库结果：待确认，停在该页，不计失败也不记失败；下一刻按进度续跑', async () => {
    const { world, adjustment, group, run, attempts, progress, actions, seen } = await pagedWorld(
      'oa29-page-unknown',
      'lose-blind',
    );
    // 基线：复核事务失败的错误直接从运行器抛出（落入计次分支）；应改为本刻平稳停下并报待确认。
    await expect(run(), '待确认：本刻停在该页').resolves.toEqual({
      claimed: true,
      completed: [],
      stopped: 'unconfirmed',
    });
    expect(seen, '没有继续下一页').toEqual([0, 1]);
    expect(await progress(), '第 2 页其实已落库').toBe('2');
    expect(await attempts(), '不计失败').toEqual([]);
    expect(await actions()).not.toContain('group.retry');
    expect(await actions()).not.toContain('group.failed');
    expect((await itemResults(world.db, world.tenant.id, adjustment.id)).get(group)).toMatchObject({
      execution_result: null,
      exec_phase: 0,
    });

    expect(await run()).toEqual({ claimed: true, completed: [adjustment.id] });
    expect(seen, '从已落库的进度续跑，第 2 页不重复写').toEqual([0, 1, 2, 3]);
    expect(await progress()).toBe('3');
    expect(await attempts()).toEqual([]);
    expect(await world.state(adjustment.id)).toMatchObject({ success_count: 1, failure_count: 0 });
  });
});
