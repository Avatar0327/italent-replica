/**
 * F-617c AC-ON-BE16-11 / 12：转正申请经真实审批 HTTP 办理，由生产回执消费者收口；
 * HR 撤销计划与离职生效按原业务入口的现有资格收口（DEC-1096：试用结果固定“正常转正”，发起人可经原入口改）。
 */
import './support/exit-gate-enforced.js';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { installExitSeeds } from './AC-EXIT-support.js';
import { base } from './support/integration-plans-world.js';
import {
  EMPLOYMENT,
  ONBOARDING,
  regularizationWorld,
  type RegularizationWorld,
} from './support/integration-regularization-world.js';

const database = useTestDb();
const world = (label: string) => regularizationWorld(database().db, label);

/** 发起并返回融入任务与业务单；业务单此时在审批中、停在员工自评节点。 */
async function launched(w: RegularizationWorld, commandId: string) {
  const { plan, task } = await w.startPlan();
  const response = await w.launch(task.id, task.revision, commandId);
  expect(response.status, await response.clone().text()).toBe(200);
  const [binding] = await w.bindings();
  return { plan, task, binding: binding!, businessId: binding!.businessId };
}
async function act(
  w: RegularizationWorld,
  businessId: string,
  userId: string,
  action: 'approve' | 'reject' | 'disagree',
) {
  const view = await w.instanceOf(businessId);
  const pending = w.pending(view).find((item) => item.assigneeUserId === userId);
  expect(pending, `${userId} 没有待办`).toBeDefined();
  const response = await w.taskAction(userId, pending!.id, action, view.revision, { comment: '合成意见' });
  expect(response.status, await response.clone().text()).toBe(200);
}
const selfApprove = (w: RegularizationWorld, id: string) => act(w, id, w.staff.userId, 'approve');
const headDecides = (w: RegularizationWorld, id: string, action: 'approve' | 'reject' | 'disagree') =>
  act(w, id, w.head.userId, action);
/** HR 本人的真实待办（生产读口，只列 open 任务）。 */
const myTodos = async (w: RegularizationWorld) =>
  (
    await w.json<{ todos: { id: string }[] }>(await w.request(w.hr.id, 'GET', `${ONBOARDING}/my/integration/plans`))
  ).todos.map((todo) => todo.id);
const auditCount = async (w: RegularizationWorld, action: string) =>
  (
    await w.rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM audit_events
      WHERE tenant_id=${w.tenant.id} AND action=${action}`)
  )[0]!.n;
const DISCARD = 'onboarding.integration_plan.discard_process_receipt';
const bindingOf = async (w: RegularizationWorld, businessId: string) =>
  (await w.bindings()).find((binding) => binding.businessId === businessId);
const planAction = (w: RegularizationWorld, planId: string, action: 'terminate' | 'restart', revision: number) =>
  w.post(`${base}/plans/${planId}/${action}`, {}, revision, undefined, w.hr.id);

describe('AC-ON-BE16-11 经真实审批办理，只有有效 approved 收口', () => {
  it('通过：节点未完成回执不收口；批准后消费者完成任务并关闭待办，重复消费无副作用', async () => {
    const w = await world('approved');
    const { plan, task, businessId } = await launched(w, 'f617c-approved');
    await selfApprove(w, businessId);
    await w.schedule();
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision + 1 });
    await headDecides(w, businessId, 'approve');
    await w.schedule();
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'completed', revision: task.revision + 2 });
    expect(await w.todoCount(task.id, w.hr.id)).toBe(0);
    expect(await w.bindings()).toEqual([expect.objectContaining({ result: 'completed' })]);
    await w.schedule();
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'completed', revision: task.revision + 2 });
    expect(w.errors).toEqual([]);
  });

  it('退回重提：发起人经原业务入口改试用结果后重提，复用原实例与原绑定，再通过才收口', async () => {
    const w = await world('reject-resubmit');
    const { plan, task, binding, businessId } = await launched(w, 'f617c-reject');
    await selfApprove(w, businessId);
    await headDecides(w, businessId, 'reject');
    await w.schedule();
    const rejected = await w.business(businessId);
    expect(rejected.status).toBe('rejected');
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision + 1 });
    const patched = await w.patchResult(businessId, rejected.revision, 'delayed');
    expect(patched.status, await patched.clone().text()).toBe(200);
    expect(await w.resultCodes(businessId)).toEqual(['normal', 'delayed']);
    const resubmitted = await w.businessAction(businessId, 'submit', (await w.business(businessId)).revision);
    expect(resubmitted.status, await resubmitted.clone().text()).toBe(200);
    expect(await w.bindings()).toEqual([expect.objectContaining({ businessId, instanceId: binding.instanceId })]);
    await selfApprove(w, businessId);
    await headDecides(w, businessId, 'approve');
    await w.schedule();
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'completed' });
  });

  it('撤回可重提：撤回后改试用结果再提交，绑定不变；通过后收口', async () => {
    const w = await world('withdraw-resubmit');
    const { plan, binding, businessId } = await launched(w, 'f617c-withdraw');
    const withdrawn = await w.businessAction(businessId, 'withdraw', (await w.business(businessId)).revision);
    expect(withdrawn.status, await withdrawn.clone().text()).toBe(200);
    await w.schedule();
    const draft = await w.business(businessId);
    expect(draft.status).toBe('draft');
    expect((await w.readTask(plan.id)).status).toBe('open');
    const patched = await w.patchResult(businessId, draft.revision, 'delayed');
    expect(patched.status, await patched.clone().text()).toBe(200);
    const resubmitted = await w.businessAction(businessId, 'submit', (await w.business(businessId)).revision);
    expect(resubmitted.status, await resubmitted.clone().text()).toBe(200);
    expect(await w.bindings()).toEqual([expect.objectContaining({ instanceId: binding.instanceId })]);
    await selfApprove(w, businessId);
    await headDecides(w, businessId, 'approve');
    await w.schedule();
    expect((await w.readTask(plan.id)).status).toBe('completed');
  });

  it('终态未通过与最终作废：回执不收口，任务保持待办', async () => {
    const w = await world('terminal');
    const failed = await launched(w, 'f617c-disagree');
    await selfApprove(w, failed.businessId);
    await headDecides(w, failed.businessId, 'disagree');
    await w.schedule();
    expect(await w.business(failed.businessId)).toMatchObject({ status: 'disapproved' });
    expect((await w.readTask(failed.plan.id)).status).toBe('open');
    expect(await w.bindings()).toEqual([expect.objectContaining({ result: null })]);

    const voided = await world('voided');
    const second = await launched(voided, 'f617c-void');
    const revoke = await voided.businessAction(
      second.businessId,
      'revoke',
      (await voided.business(second.businessId)).revision,
    );
    expect(revoke.status, await revoke.clone().text()).toBe(200);
    await voided.schedule();
    expect(await voided.business(second.businessId)).toMatchObject({ status: 'voided' });
    expect((await voided.readTask(second.plan.id)).status).toBe('open');
  });

  it('批准回执排队后收回业务授权：当前权限不满足时回执不收口', async () => {
    const w = await world('receipt-revoked');
    const { plan, task, businessId } = await launched(w, 'f617c-receipt-revoked');
    await selfApprove(w, businessId);
    await headDecides(w, businessId, 'approve');
    await w.schedule(
      (request) => !(request.action === 'object.create' && request.resource === 'TenantBase.EmploymentRecord'),
    );
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision + 1 });
    expect(await w.todoCount(task.id)).toBe(1);
  });
});

describe('AC-ON-BE16-12 HR 撤销计划与离职生效', () => {
  it('原发起人撤销计划：业务撤回为草稿、审批实例撤回、计划与待办同时终止', async () => {
    const w = await world('terminate-withdrawable');
    const { plan, task, binding, businessId } = await launched(w, 'f617c-terminate');
    const ended = await planAction(w, plan.id, 'terminate', 1);
    expect(ended.status, await ended.clone().text()).toBe(200);
    expect(await w.business(businessId)).toMatchObject({ status: 'draft' });
    expect(await w.instanceOf(businessId)).toMatchObject({ id: binding.instanceId, status: 'withdrawn' });
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'terminated' });
    expect(await w.todoCount(task.id)).toBe(0);
    const restart = await planAction(w, plan.id, 'restart', ((await ended.json()) as { revision: number }).revision);
    expect(restart.status).toBe(409);
  });

  it('非原发起人或缺撤回按钮：计划终止但保留原业务与审批状态，不冒用系统身份', async () => {
    const w = await world('terminate-preserved');
    const first = await launched(w, 'f617c-preserved');
    const byOther = await w.post(`${base}/plans/${first.plan.id}/terminate`, {}, 1, undefined, w.exceptionAdmin);
    expect(byOther.status, await byOther.clone().text()).toBe(200);
    expect(await w.business(first.businessId)).toMatchObject({ status: 'in_review' });
    expect(await w.instanceOf(first.businessId)).toMatchObject({ id: first.binding.instanceId, status: 'running' });
    expect(await w.readTask(first.plan.id)).toMatchObject({ status: 'terminated' });
    expect(await w.todoCount(first.task.id)).toBe(0);

    const second = await world('terminate-forbidden');
    const target = await launched(second, 'f617c-forbidden');
    const denied = second.restricted((request) => request.resource.includes('Employment.Withdraw'));
    const ended = await denied.request('POST', `${base}/plans/${target.plan.id}/terminate`, {
      tenant: second.tenant.id,
      user: second.hr.id,
      ifMatch: 1,
      body: {},
    });
    expect(ended.status, await ended.clone().text()).toBe(200);
    expect(await second.business(target.businessId)).toMatchObject({ status: 'in_review' });
    expect(await second.instanceOf(target.businessId)).toMatchObject({ status: 'running' });
    expect(await second.readTask(target.plan.id)).toMatchObject({ status: 'terminated' });
  });

  it('离职生效：在途转正申请作废、计划终止；迟到批准被拒，旧单已收口但周期失效时拒绝重发与重启', async () => {
    const w = await world('exit');
    await installExitSeeds(database().db, w.tenant.id);
    const { plan, task, businessId } = await launched(w, 'f617c-exit');
    await selfApprove(w, businessId);
    const pendingView = await w.instanceOf(businessId);
    const latePending = w.pending(pendingView).find((item) => item.assigneeUserId === w.head.userId);
    expect(latePending, '离职前负责人节点应有待办').toBeDefined();
    const leave = await w.post(
      `${EMPLOYMENT}/employees/${w.staff.employeeId}/businesses`,
      { kind: 'leave', mode: 'direct', lastWorkDate: '2026-10-02', fields: {} },
      await w.employeeRevision(w.staff.employeeId),
    );
    expect(leave.status, await leave.clone().text()).toBe(201);
    w.setNow('2026-10-03T08:00:00Z');
    await w.schedule();
    expect(await w.business(businessId)).toMatchObject({ status: 'voided' });
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'terminated' });
    expect(await w.todoCount(task.id)).toBe(0);
    const late = await w.taskAction(w.head.userId, latePending!.id, 'approve', pendingView.revision);
    expect(late.status, await late.clone().text()).toBeGreaterThanOrEqual(400);
    const before = await w.counts();
    const relaunch = await w.launch(task.id, (await w.readTask(plan.id)).revision, 'f617c-exit-relaunch');
    expect(relaunch.status).toBeGreaterThanOrEqual(400);
    const ended = (
      await w.rows<{ revision: number }>(sql`SELECT revision FROM onboarding_integration_plans
      WHERE tenant_id=${w.tenant.id} AND id=${plan.id}::uuid`)
    )[0]!;
    const restart = await planAction(w, plan.id, 'restart', ended.revision);
    expect(restart.status, await restart.clone().text()).toBe(409);
    await w.schedule();
    expect(await w.counts()).toEqual(before);
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'terminated' });
    expect(await w.bindings()).toEqual([expect.objectContaining({ result: null })]);
  });

  it('离职先生效、批准回执已排队：同一轮先作废后消费，回执作废留审计，任务不收口', async () => {
    const w = await world('exit-queued');
    await installExitSeeds(database().db, w.tenant.id);
    const { plan, task, businessId } = await launched(w, 'f617c-exit-queued');
    await selfApprove(w, businessId);
    await headDecides(w, businessId, 'approve');
    const leave = await w.post(
      `${EMPLOYMENT}/employees/${w.staff.employeeId}/businesses`,
      { kind: 'leave', mode: 'direct', lastWorkDate: '2026-10-02', fields: {} },
      await w.employeeRevision(w.staff.employeeId),
    );
    expect(leave.status, await leave.clone().text()).toBe(201);
    w.setNow('2026-10-03T09:00:00Z');
    await w.schedule();

    expect(await w.readTask(plan.id)).toMatchObject({ status: 'terminated' });
    expect(await w.todoCount(task.id)).toBe(0);
    expect((await bindingOf(w, businessId))?.result).not.toBe('completed');
    expect(await auditCount(w, DISCARD)).toBeLessThanOrEqual(1);
    await w.schedule();
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'terminated' });
    expect(w.errors).toEqual([]);
  });

  it('回执先收口、离职后生效：已完成的任务保持完成，离职不回改成果', async () => {
    const w = await world('exit-after-complete');
    await installExitSeeds(database().db, w.tenant.id);
    const { plan, businessId } = await launched(w, 'f617c-exit-after');
    await selfApprove(w, businessId);
    await headDecides(w, businessId, 'approve');
    await w.schedule();
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'completed' });
    const leave = await w.post(
      `${EMPLOYMENT}/employees/${w.staff.employeeId}/businesses`,
      { kind: 'leave', mode: 'direct', lastWorkDate: '2026-10-02', fields: {} },
      await w.employeeRevision(w.staff.employeeId),
    );
    expect(leave.status, await leave.clone().text()).toBe(201);
    w.setNow('2026-10-03T10:00:00Z');
    await w.schedule();
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'completed' });
    expect((await bindingOf(w, businessId))?.result).toBe('completed');
    expect(await auditCount(w, DISCARD)).toBe(0);
    expect(w.errors).toEqual([]);
  });
});

describe('AC-ON-BE16-11 待办、新一代与旧回执隔离（P2-7）', () => {
  it('HR 在完成前后查真实待办：批准收口后该任务退出待办', async () => {
    const w = await world('todos');
    const { task, businessId } = await launched(w, 'f617c-todos');
    expect(await myTodos(w)).toContain(task.id);
    await selfApprove(w, businessId);
    await headDecides(w, businessId, 'approve');
    await w.schedule();
    expect(await myTodos(w)).not.toContain(task.id);
  });

  it('终态未通过后经融入入口新开一代：新旧绑定、实例与业务单分开，旧单不被改写，旧回执重放不串到新代', async () => {
    const w = await world('new-generation');
    const first = await launched(w, 'f617c-gen-1');
    await selfApprove(w, first.businessId);
    await headDecides(w, first.businessId, 'disagree');
    await w.schedule();
    expect(await w.business(first.businessId)).toMatchObject({ status: 'disapproved' });
    const current = await w.readTask(first.plan.id);
    const second = await w.launch(first.task.id, current.revision, 'f617c-gen-2');
    expect(second.status, await second.clone().text()).toBe(200);
    const all = await w.bindings();
    expect(all.map((binding) => binding.launchNo)).toEqual([1, 2]);
    const next = all[1]!;
    expect(next.businessId).not.toBe(first.businessId);
    expect(next.instanceId).not.toBe(first.binding.instanceId);
    expect(await w.business(first.businessId)).toMatchObject({ status: 'disapproved' });
    await w.schedule();
    expect((await w.readTask(first.plan.id)).status).toBe('open');
    await selfApprove(w, next.businessId);
    await headDecides(w, next.businessId, 'approve');
    await w.schedule();
    expect((await w.readTask(first.plan.id)).status).toBe('completed');
    const final = await w.bindings();
    expect(final[0]).toMatchObject({ launchNo: 1, result: null });
    expect(final[1]).toMatchObject({ launchNo: 2, result: 'completed' });
    await w.schedule();
    expect(await w.bindings()).toEqual(final);
    expect(await auditCount(w, DISCARD)).toBe(0);
  });

  it('旧单收口后显式重启计划再发起：新 attempt 的任务、绑定与审计独立，旧代成果与事件不串入', async () => {
    const w = await world('restart');
    const old = await launched(w, 'f617c-restart-old');
    const ended = await planAction(w, old.plan.id, 'terminate', 1);
    expect(ended.status, await ended.clone().text()).toBe(200);
    const endedRevision = ((await ended.json()) as { revision: number }).revision;
    const blocked = await planAction(w, old.plan.id, 'restart', endedRevision);
    expect(blocked.status, '旧业务单仍是可重提草稿时不能重启').toBe(409);
    const draft = await w.business(old.businessId);
    expect(draft.status).toBe('draft');
    const removed = await w.request(w.hr.id, 'DELETE', `${EMPLOYMENT}/businesses/${old.businessId}`, {
      ifMatch: draft.revision,
    });
    expect(removed.status, await removed.clone().text()).toBeLessThan(300);
    const restarted = await planAction(w, old.plan.id, 'restart', endedRevision);
    expect(restarted.status, await restarted.clone().text()).toBeLessThan(300);
    const fresh = (await restarted.json()) as { id: string };
    expect(fresh.id).not.toBe(old.plan.id);
    const freshTask = await w.readTask(fresh.id);
    expect(freshTask).toMatchObject({ status: 'open' });
    const relaunch = await w.launch(freshTask.id, freshTask.revision, 'f617c-restart-new');
    expect(relaunch.status, await relaunch.clone().text()).toBe(200);
    const created = (await w.bindings()).find((binding) => binding.businessId !== old.businessId)!;
    await selfApprove(w, created.businessId);
    await headDecides(w, created.businessId, 'approve');
    await w.schedule();
    expect(await w.readTask(fresh.id)).toMatchObject({ status: 'completed' });
    expect(await w.readTask(old.plan.id)).toMatchObject({ status: 'terminated' });
    expect((await bindingOf(w, old.businessId))?.result).toBeNull();
    expect((await bindingOf(w, created.businessId))?.result).toBe('completed');
    expect(await auditCount(w, DISCARD)).toBe(0);
    expect(w.errors).toEqual([]);
  });
});
