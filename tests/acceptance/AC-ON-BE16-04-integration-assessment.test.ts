import './support/exit-gate-enforced.js';
import {
  and,
  employmentCycles,
  employmentOutbox,
  eq,
  onboardingIntegrationAssignees,
  onboardingIntegrationTasks,
  withTenant,
} from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { installExitSeeds } from './AC-EXIT-support.js';
import { assessmentWorld } from './AC-PB-BE15b1-support.js';
import { allowAll, tenantApi } from './support/tenant-api.js';
import { base, day } from './support/integration-plans-world.js';

const database = useTestDb();

it.each([
  ['probation', 'complete'],
  ['regularization', 'complete'],
  ['probation', 'revoked'],
  ['regularization', 'terminated'],
  ['probation', 'withdrawn'],
  ['probation', 'withdrawal_disabled'],
  ['probation', 'departed'],
] as const)('AC-ON-BE16-04/05 %s %s 真实考核审批、当前权限和迟到回执', async (type, outcome) => {
  const { db } = database();
  const w = await assessmentWorld(db, `integration-${type}`, { assessmentWithdrawal: outcome === 'withdrawn' });
  const person = await w.probationer('融入考核员工');
  const run = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, w.tenant.id, fn);
  const read = async (planId: string) =>
    (
      await run((tx) =>
        tx.select().from(onboardingIntegrationTasks).where(eq(onboardingIntegrationTasks.planId, planId)),
      )
    )[0]!;
  const [cycle] = await run((tx) =>
    tx.select().from(employmentCycles).where(eq(employmentCycles.employeeId, person.employeeId)),
  );
  const post = async (path: string, body: unknown, revision = 0, commandId?: string) =>
    w.request(w.hr.id, 'POST', path, {
      ifMatch: revision,
      body,
      ...(commandId ? { idempotencyKey: commandId } : {}),
    });
  const created = async (path: string, body: unknown) => {
    const response = await post(path, body);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as { id: string };
  };
  const pool = await created(`${base}/task-pool`, {
    code: 'INTEGRATION_PB',
    name: '融入考核',
    category: 'probation_assessment',
    action: { type: 'assessment', assessmentType: type, name: '融入冻结考核' },
  });
  await created(`${base}/schemes`, {
    name: { 'zh-CN': '融入考核方案' },
    orgIds: [w.department],
    stages: [
      {
        name: '考核',
        start: day(1),
        due: day(30),
        tasks: [
          {
            poolTaskId: pool.id,
            start: day(1),
            due: day(30),
            assignee: { type: 'member', id: w.hr.id },
            employeeVisible: true,
            reminder: { mode: 'inherit' },
          },
        ],
      },
    ],
  });
  const plan = await created(`${base}/plans`, { staffId: cycle!.id });
  const task = await read(plan.id);
  const path = `/api/tenant/onboarding/my/integration/tasks/${task.id}/complete`;
  const commandId = `integration-assessment-${type}`;
  const launch = () => post(path, { values: {} }, task.revision, commandId);
  let allowAssessment = false;
  const authorize = (request: Parameters<typeof allowAll>[0]) =>
    request.resource !== 'TenantBase.ProbationAssessment' || request.action !== 'object.create' || allowAssessment;
  const denied = tenantApi(db, { clock: w.clock, authorize });
  if (outcome === 'revoked') {
    const blocked = await denied.request('POST', path, {
      tenant: w.tenant.id,
      user: w.hr.id,
      ifMatch: task.revision,
      body: { values: {} },
    });
    expect(blocked.status).toBe(403);
    expect(await read(plan.id)).toMatchObject({ assessmentId: null, revision: task.revision });
  }
  const launched = await launch();
  expect(launched.status, '融入办理应发起真实考核审批').toBe(200);
  const receipt = (await launched.json()) as { status: string; revision: number };
  expect(receipt).toMatchObject({ status: 'processing', revision: task.revision + 1 });
  expect(await (await launch()).json()).toEqual(receipt);
  const linked = (await read(plan.id)) as typeof task & { assessmentId: string };
  expect(linked.status).toBe('open');
  expect(await w.get(linked.assessmentId)).toMatchObject({
    employeeId: person.employeeId,
    assessmentType: type,
    assessmentName: '融入冻结考核',
    status: 'in_review',
  });
  expect(await w.instance(linked.assessmentId)).toMatchObject({ approvalType: `${type}_assessment` });
  if (outcome === 'withdrawn' || outcome === 'withdrawal_disabled') {
    const planPath = `${base}/plans/${plan.id}`;
    const initial = await w.json<{ revision: number }>(await w.request(w.hr.id, 'GET', planPath));
    const sync = (planRevision: number, taskRevision: number) =>
      post(`${planPath}/sync-task-text`, { targets: [{ id: task.id, revision: taskRevision }] }, planRevision);
    const first = await w.json<{ revision: number }>(await sync(initial.revision, receipt.revision));
    const synced = await w.json<{ revision: number }>(await sync(first.revision, receipt.revision + 1));
    const approval = await w.instance(linked.assessmentId);
    expect(approval.status).toBe('running');
    expect(synced.revision, '显式同步后计划与审批实例须使用不同版本').not.toBe(approval.revision);
    expect((await post(`${planPath}/terminate`, {}, first.revision)).status).toBe(409);
    const ended = await w.json<{ revision: number; status: string }>(
      await post(`${planPath}/terminate`, {}, synced.revision),
    );
    expect(ended.status).toBe('terminated');
    if (outcome === 'withdrawal_disabled') {
      expect(await w.instance(linked.assessmentId)).toMatchObject({
        id: approval.id,
        status: 'running',
        revision: approval.revision,
      });
      expect(await w.get(linked.assessmentId)).toMatchObject({ status: 'in_review' });
      const blockedRestart = await post(`${planPath}/restart`, {}, ended.revision);
      expect(blockedRestart.status).toBe(409);
      expect(await blockedRestart.json()).toMatchObject({
        error: { details: { reason: 'INTEGRATION_ASSESSMENT_IN_FLIGHT' } },
      });
      return;
    }
    expect(await w.instance(linked.assessmentId), '撤销计划须实际撤回原审批').toMatchObject({
      id: approval.id,
      status: 'withdrawn',
      revision: approval.revision + 1,
    });
    expect(await w.get(linked.assessmentId)).toMatchObject({ status: 'cancelled' });
    const restarted = await w.json<{ id: string; status: string }>(
      await post(`${planPath}/restart`, {}, ended.revision),
    );
    expect(restarted).toMatchObject({ status: 'active' });
    expect(restarted.id).not.toBe(plan.id);
    return;
  }
  if (outcome === 'terminated') {
    const acted = (action: string, ifMatch: number) =>
      w.request(w.exceptionAdmin, 'POST', `${base}/plans/${plan.id}/${action}`, { ifMatch, body: {} });
    const ended = await acted('terminate', 1);
    expect(ended.status, await ended.clone().text()).toBe(200);
    const restart = await acted('restart', 2);
    expect(restart.status).toBe(409);
    expect(await restart.json()).toMatchObject({ error: { details: { reason: 'INTEGRATION_ASSESSMENT_IN_FLIGHT' } } });
    expect((await read(plan.id)).status).toBe('terminated');
  }
  await w.complete(linked.assessmentId, person, { managerRating: 'meets' });
  await run(async (tx) => {
    const approvalEvents = await tx
      .select()
      .from(employmentOutbox)
      .where(
        and(
          eq(employmentOutbox.objectId, linked.assessmentId),
          eq(employmentOutbox.eventType, 'employment.assessment.approve'),
        ),
      );
    expect(approvalEvents).toHaveLength(1);
    const { id: _duplicateId, ...event } = approvalEvents[0]!;
    if (outcome === 'complete')
      await tx.insert(employmentOutbox).values({ ...event, commandId: `duplicate-${commandId}` });
  });
  expect((await read(plan.id)).status).toBe(outcome === 'terminated' ? 'terminated' : 'open');
  if (outcome === 'departed') {
    await installExitSeeds(db, w.tenant.id);
    const leave = await post(
      `/api/tenant/employment/employees/${person.employeeId}/businesses`,
      { kind: 'leave', mode: 'direct', lastWorkDate: '2026-10-02', fields: {} },
      await w.employeeRevision(person.employeeId),
    );
    expect(leave.status, await leave.clone().text()).toBe(201);
    w.setNow('2026-10-03T08:00:00Z');
  }
  const errors: unknown[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    await startEmploymentActivationScheduler(db, {
      clock: w.clock,
      integrationAuthorize: outcome === 'revoked' ? authorize : allowAll,
      onError: (error) => errors.push(error),
    }).stop();
  }
  expect(errors).toEqual([]);
  if (outcome === 'revoked') {
    expect(await read(plan.id)).toMatchObject({ status: 'open', revision: task.revision + 1 });
    allowAssessment = true;
    await startEmploymentActivationScheduler(db, { clock: w.clock, integrationAuthorize: authorize }).stop();
    expect(await read(plan.id)).toMatchObject({ status: 'open', revision: task.revision + 1 });
    return;
  }
  expect(await read(plan.id)).toMatchObject({
    status: outcome === 'terminated' || outcome === 'departed' ? 'terminated' : 'completed',
    revision: task.revision + 2,
  });
  expect(
    await run((tx) =>
      tx.select().from(onboardingIntegrationAssignees).where(eq(onboardingIntegrationAssignees.taskId, task.id)),
    ),
  ).toEqual([expect.objectContaining({ active: outcome === 'complete' })]);
  const mine = await w.request(w.hr.id, 'GET', '/api/tenant/onboarding/my/integration/plans');
  expect(await w.json(mine)).toMatchObject({ todos: [] });
  if (outcome === 'complete') {
    const lookup = await w.request(w.hr.id, 'GET', `/api/tenant/commands/${commandId}/result`);
    expect(await w.json(lookup)).toMatchObject({ status: 'succeeded', businessId: task.id });
  }
});
