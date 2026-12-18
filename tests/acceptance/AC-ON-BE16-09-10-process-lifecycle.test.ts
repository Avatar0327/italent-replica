import { randomUUID } from 'node:crypto';
import {
  and,
  approvalInstances as instances,
  approvalOutbox as outbox,
  approvalProcesses,
  approvalProcessConditions,
  approvalProcessVersions,
  commandLedger,
  employmentBusinessObjects as business,
  eq,
  onboardingIntegrationAssignees as assignees,
  onboardingIntegrationProcessBindings as bindings,
  onboardingIntegrationTaskPool as pool,
  onboardingIntegrationTasks as tasks,
  permissionGrants,
  permissionProfileApps,
  permissionProfileButtons,
  permissionProfileFields,
  permissionProfileObjects,
  permissionProfiles,
  permissionUserPersonLinks,
  sql,
  type Tx,
} from '@italent/db';
import { APPROVAL_TYPES, buttonResource } from '@italent/domain';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import type { CommandResult } from '../../apps/api/src/commands.js';
import { AppError } from '../../apps/api/src/errors.js';
import { refreshApprovedDashboardDate } from '../../apps/api/src/modules/approval/dashboard-date.js';
import { candidates, evaluate, replicaMatch } from '../../apps/api/src/modules/approval/matching.js';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import { lockEmploymentEmployee } from '../../apps/api/src/modules/employment/record-store.js';
import type { IntegrationProcessAdapter } from '../../apps/api/src/modules/onboarding/integration-process-adapter.js';
import * as tasksComplete from '../../apps/api/src/modules/onboarding/integration-task-complete.js';
import * as plans from '../../apps/api/src/modules/onboarding/integration-plans.js';
import * as receipts from '../../apps/api/src/modules/onboarding/integration-process-receipts.js';
import { completeIntegrationForm } from '../../apps/api/src/modules/onboarding/integration-task-complete.js';
import { MY_INTEGRATION } from '../../apps/api/src/modules/onboarding/integration-task-access.js';
import { openScheduledIntegrationTask } from '../../apps/api/src/modules/onboarding/integration-task-start.js';
import { createPermissionAuthorizer } from '../../apps/api/src/modules/permission/authorizer.js';
import { scopeAppOf } from '../../apps/api/src/modules/permission/module-access.js';
import { base, day, world } from './support/integration-plans-world.js';
import { allowAll, tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const approvalType = 'transfer';
const reason = (value: string) => ({ details: { reason: value } });
const unavailable = reason('INTEGRATION_PROCESS_UNAVAILABLE');
const noMatch = reason('APPROVAL_PROCESS_NOT_MATCHED');
const inFlight = reason('INTEGRATION_PROCESS_IN_FLIGHT');
const command = 'f617b-submit';
type Plan = Awaited<ReturnType<typeof plans.startIntegrationPlan>>;
type Task = typeof tasks.$inferSelect;

async function fixture(label: string, options: { scheduled?: boolean; admit?: boolean } = {}) {
  const w = await world(database, label);
  const orgId = (await w.s.org('生命周期测试部门', { establishedOn: '2026-01-01' })).id;
  const subject = await w.hire('生命周期测试员工', orgId);
  const poolBody = {
    code: 'F617B',
    name: '流程测试任务',
    category: 'administrative',
    action: { type: 'form', fields: [] },
  };
  const created = await w.api.request('POST', `${base}/task-pool`, { ...w.as, ifMatch: 0, body: poolBody });
  expect(created.status).toBe(201);
  const { id: poolId } = (await created.json()) as { id: string };
  const scheme = await w.api.request('POST', `${base}/schemes`, {
    ...w.as,
    ifMatch: 0,
    body: {
      name: { 'zh-CN': '生命周期测试方案' },
      orgIds: [orgId],
      stages: [
        {
          name: '阶段',
          start: day(1),
          due: day(20),
          tasks: [
            {
              poolTaskId: poolId,
              start: day(options.scheduled ? 10 : 1),
              due: day(20),
              assignee: { type: 'member', id: w.as.user },
              employeeVisible: true,
              reminder: { mode: 'inherit' },
            },
          ],
        },
      ],
    },
  });
  expect(scheme.status, await scheme.clone().text()).toBe(201);

  async function publish(type: 'transfer' | 'leave' = approvalType, matches = true) {
    return w.run(async (tx) => {
      const [process] = await tx
        .insert(approvalProcesses)
        .values({
          tenantId: w.tenantId,
          code: `${type}-${randomUUID()}`,
          approvalType: type,
          objectCode: APPROVAL_TYPES[type].objectCode,
          createdBy: w.as.user,
        })
        .returning();
      const [version] = await tx
        .insert(approvalProcessVersions)
        .values({
          tenantId: w.tenantId,
          processId: process!.id,
          versionNo: 1,
          name: '测试流程',
          exceptionAdminUserId: w.as.user,
          conditionExpression: matches ? '' : '1',
          createdBy: w.as.user,
        })
        .returning();
      if (!matches)
        await tx.insert(approvalProcessConditions).values({
          tenantId: w.tenantId,
          versionId: version!.id,
          itemNo: 1,
          fieldPath: 'processCode',
          operator: 'eq',
          valueText: 'other',
        });
      await tx
        .update(approvalProcessVersions)
        .set({ status: 'published', publishedAt: w.ctx().now, publishedBy: w.as.user })
        .where(eq(approvalProcessVersions.id, version!.id));
      await tx
        .update(approvalProcesses)
        .set({ status: 'active', currentVersionId: version!.id })
        .where(eq(approvalProcesses.id, process!.id));
      return process!.id;
    });
  }

  const policy = {
    integration: true,
    source: true,
    button: true,
    field: true,
    inScope: true,
    resumable: false,
    storageDown: false,
    wrongCycle: false,
    immediate: false,
    closeDenied: false,
  };
  const deps = {
    db: w.db,
    authorize: async ({ action, resource, fields }: Parameters<typeof allowAll>[0]) =>
      resource?.includes('IntegrationComplete')
        ? policy.integration
        : action !== 'object.update' || !fields?.includes('formValues'),
    clock: () => w.ctx().now,
  };
  const authorize: IntegrationProcessAdapter['authorizeLaunch'] = async () => {
    if (policy.storageDown) throw new AppError('SERVICE_UNAVAILABLE', '合成读失败');
    if (!policy.inScope) throw new AppError('NOT_FOUND', '测试业务不可见');
    if (!policy.source || !policy.button) throw new AppError('FORBIDDEN', '没有原业务发起权限');
    if (!policy.field) throw new AppError('FIELD_FORBIDDEN', '没有原业务字段写权限');
  };
  const adapter: IntegrationProcessAdapter = {
    businessType: 'employment',
    async locate(tx, tenantId, businessId) {
      const [record] = await tx
        .select()
        .from(business)
        .where(and(eq(business.tenantId, tenantId), eq(business.id, businessId)))
        .for('no key update');
      return (
        (record && {
          employeeId: record.employeeId,
          staffId: policy.wrongCycle ? randomUUID() : subject.cycleId,
        }) ||
        null
      );
    },
    authorizeLaunch: authorize,
    async authorizeReceipt(tx, ctx) {
      await authorize(tx, ctx, { employeeId: subject.employeeId, staffId: subject.cycleId });
    },
    async checkDuplicate() {},
    async launch(tx, ctx, target) {
      const [record] = await tx
        .insert(business)
        .values({
          tenantId: ctx.tenantId,
          employeeId: target.employeeId,
        })
        .returning();
      const available = await candidates(tx, ctx.tenantId, {
        objectCode: APPROVAL_TYPES[approvalType].objectCode,
        approvalType,
        scope: 'published',
      });
      const matched = replicaMatch(
        evaluate(available, { values: { processCode: 'fixture' }, orgAncestors: {} }),
        approvalType,
      );
      if (!matched) throw new AppError('CONFLICT', '测试流程不匹配', noMatch.details);
      const [instance] = await tx
        .insert(instances)
        .values({
          tenantId: ctx.tenantId,
          processId: matched.processId,
          versionId: matched.version.id,
          approvalType,
          objectCode: APPROVAL_TYPES[approvalType].objectCode,
          businessType: 'employment',
          businessId: record!.id,
          subjectEmployeeId: target.employeeId,
          initiatorUserId: ctx.userId,
          title: '测试业务',
          status: policy.immediate ? 'approved' : 'running',
        })
        .returning();
      await tx.insert(outbox).values({
        tenantId: ctx.tenantId,
        objectType: 'approval-instance',
        objectId: instance!.id,
        revision: instance!.revision,
        eventType: 'approval.instance.started',
        commandId: ctx.commandId,
        createdAt: ctx.now,
      });
      if (policy.immediate) await event(tx, instance!.id, instance!.revision, 'approved');
      return { businessId: record!.id, approvalInstanceId: instance!.id };
    },
    async canResubmit() {
      return policy.resumable;
    },
    async close(tx, _ctx, reference) {
      await tx.update(instances).set({ status: 'withdrawn' }).where(eq(instances.id, reference.approvalInstanceId));
      if (policy.closeDenied) throw new AppError('FORBIDDEN', '原业务拒绝撤回');
      return 'closed';
    },
  };
  const registrations = { [approvalType]: { enabled: true, adapter } };
  async function markPool() {
    await w.run((tx) =>
      tx.update(pool).set({ formFields: null, processApprovalType: approvalType }).where(eq(pool.id, poolId)),
    );
  }
  if (options.admit) await markPool();

  // 参数由服务端可信调用方提供。旧实现仍执行真实入口并按既有规则拒绝流程。
  const start = (reg = registrations): Promise<Plan> =>
    w.run((tx) =>
      Reflect.apply(plans.startIntegrationPlan, undefined, [
        tx,
        w.ctx(),
        { staffId: subject.cycleId, facts: { orgId }, origin: 'manual' },
        reg,
      ]),
    );
  const restart = (plan: Plan, reg = registrations): Promise<Plan> =>
    w.run((tx) => Reflect.apply(plans.restartIntegrationPlan, undefined, [tx, w.ctx(plan.revision), plan.id, reg]));
  const submit = (
    task: Task,
    options: {
      key?: string;
      values?: Record<string, unknown>;
      userId?: string;
      tenantId?: string;
      authorize?: Authorizer;
    } = {},
  ): Promise<CommandResult> =>
    Reflect.apply(completeIntegrationForm, undefined, [
      { ...deps, authorize: options.authorize ?? deps.authorize },
      { ...w.ctx(task.revision), tenantId: options.tenantId ?? w.tenantId, userId: options.userId ?? w.as.user },
      task.id,
      options.key ?? command,
      options.values ?? {},
      registrations,
    ]);

  async function seedFrozenProcess() {
    const plan = await w.start(subject.cycleId, orgId);
    await w.run((tx) =>
      tx
        .update(tasks)
        .set({ action: { type: 'process', approvalType } })
        .where(eq(tasks.planId, plan.id)),
    );
    const [task] = await w.taskRows(plan.id);
    return { plan, task: task! };
  }

  const bound = () => w.run((tx) => tx.select().from(bindings).orderBy(bindings.launchNo));
  const counts = () =>
    w.run(async (tx) => ({
      business: (await tx.select({ id: business.id }).from(business)).length,
      approvals: (await tx.select({ id: instances.id }).from(instances)).length,
      events: (await tx.select({ id: outbox.id }).from(outbox)).length,
      bindings: (await tx.select({ id: bindings.taskId }).from(bindings)).length,
      receipts: (await tx.select({ id: commandLedger.commandId }).from(commandLedger)).length,
    }));
  async function event(tx: Tx, objectId: string, revision: number, name: string) {
    const [saved] = await tx
      .insert(outbox)
      .values({
        tenantId: w.tenantId,
        objectType: 'approval-instance',
        objectId,
        revision,
        eventType: `approval.instance.${name}`,
        commandId: randomUUID(),
        createdAt: w.ctx().now,
      })
      .returning();
    return saved!.id;
  }
  const decision = (id: string, status: (typeof instances.$inferSelect)['status'], revision: number) =>
    w.run(async (tx) => {
      await tx.update(instances).set({ status, revision }).where(eq(instances.id, id));
      return event(tx, id, revision, status);
    });
  const consume = () => {
    const ports = receipts as unknown as {
      runBoundIntegrationReceiptPage(
        deps: typeof adapterDeps,
        ctx: ReturnType<typeof w.ctx>,
        registrations: typeof registry,
        after?: string,
      ): Promise<string | undefined>;
    };
    return ports.runBoundIntegrationReceiptPage(deps, w.ctx(), registrations);
  };
  const close = (taskId: string, userId = w.as.user) => {
    const ports = tasksComplete as unknown as {
      closeBoundIntegrationProcess(
        tx: Tx,
        ctx: ReturnType<typeof w.ctx>,
        taskId: string,
        registrations: typeof registry,
        reason: 'terminate',
      ): Promise<'closed' | 'preserved'>;
    };
    return w.run((tx) =>
      ports.closeBoundIntegrationProcess(tx, { ...w.ctx(), userId }, taskId, registrations, 'terminate'),
    );
  };
  const adapterDeps = deps;
  const registry = registrations;
  return {
    ...w,
    subject,
    orgId,
    poolBody,
    poolId,
    publish,
    policy,
    registrations,
    start,
    restart,
    submit,
    seedFrozenProcess,
    bound,
    counts,
    decision,
    consume,
    close,
  };
}

it('AC-ON-BE16-09 内核启动只冻结已准入类型，到期只派待办，公开配置仍为 400', async () => {
  const w = await fixture('f617b_plan', { scheduled: true, admit: true });
  const path = `${base}/task-pool`;
  const rejected = await w.api.request('POST', path, {
    ...w.as,
    ifMatch: 0,
    body: { ...w.poolBody, action: { type: 'process', approvalType } },
  });
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED', ...unavailable } });
  await expect(w.start({ transfer: { ...w.registrations.transfer, enabled: false } })).rejects.toMatchObject(
    unavailable,
  );
  await expect(w.start()).rejects.toMatchObject(noMatch);
  const processId = await w.publish();
  const plan = await w.start();
  const [scheduled] = await w.taskRows(plan.id);
  expect(scheduled).toMatchObject({ status: 'scheduled', action: { type: 'process', approvalType } });
  await w.run(async (tx) => {
    await tx.update(pool).set({ enabled: false }).where(eq(pool.id, w.poolId));
    await tx.update(approvalProcesses).set({ status: 'discarded' }).where(eq(approvalProcesses.id, processId));
  });
  await expect(
    w.run((tx) =>
      openScheduledIntegrationTask(tx, { ...w.ctx(), now: new Date('2026-11-27T08:00:00Z') }, scheduled!.id),
    ),
  ).resolves.toEqual({ opened: true });
  const [open] = await w.taskRows(plan.id);
  expect(open!.action).toEqual(scheduled!.action);
  expect(await w.bound()).toEqual([]);
  await expect(w.submit(open!)).rejects.toMatchObject(noMatch);
});

it('AC-ON-BE16-09 失配、混入请求值和错周期原子回滚，重放和并发只产生一代', async () => {
  const w = await fixture('f617b_binding');
  const { task } = await w.seedFrozenProcess();
  await w.publish('leave');
  const before = await w.counts();
  await expect(w.submit(task, { values: { businessId: randomUUID() } })).rejects.toMatchObject({
    code: 'VALIDATION_FAILED',
  });
  await expect(w.submit(task)).rejects.toMatchObject(noMatch);
  expect(await w.counts()).toEqual(before);

  await w.publish(approvalType, false);
  await expect(w.submit(task)).rejects.toMatchObject(noMatch);
  expect(await w.counts()).toEqual(before);
  await w.publish();
  w.policy.wrongCycle = true;
  await expect(w.submit(task)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await w.counts()).toEqual(before);
  w.policy.wrongCycle = false;
  const results = await Promise.all([w.submit(task), w.submit(task)]);
  const receipt = { status: 200, body: { id: task.id, revision: task.revision + 1, status: 'processing' } };
  expect(results[0], '同键成功回执只含任务 ID、revision 与 processing').toEqual(receipt);
  expect(results[1]).toEqual(receipt);
  await expect(w.submit(task, { key: 'f617b-competing' })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  expect(await w.counts()).toEqual({
    business: before.business + 1,
    approvals: before.approvals + 1,
    bindings: before.bindings + 1,
    receipts: before.receipts + 1,
    events: before.events + 1,
  });
  const [binding] = await w.bound();
  expect(binding).toMatchObject({ taskId: task.id, launchNo: 1, approvalType, businessType: 'employment' });
  await expect(w.submit({ ...task, revision: task.revision + 1 })).rejects.toMatchObject({
    code: 'IDEMPOTENCY_CONFLICT',
  });
  await expect(w.submit({ ...task, revision: task.revision + 1 }, { key: 'f617b-in-flight' })).rejects.toMatchObject(
    inFlight,
  );
});

it('AC-ON-BE16-10 当前租户和任务关系及原业务 CRUD、范围、按钮和字段权均先于副作用', async () => {
  const w = await fixture('f617b_permission');
  const { plan, task } = await w.seedFrozenProcess();
  await w.publish();
  const before = await w.counts();
  for (const [flag, code] of [
    ['integration', 'FORBIDDEN'],
    ['source', 'FORBIDDEN'],
    ['button', 'FORBIDDEN'],
    ['field', 'FIELD_FORBIDDEN'],
    ['inScope', 'NOT_FOUND'],
  ] as const) {
    w.policy[flag] = false;
    await expect(w.submit(task)).rejects.toMatchObject({ code });
    expect(await w.counts()).toEqual(before);
    w.policy[flag] = true;
  }
  const other = await world(database, 'f617b_foreign');
  await expect(w.submit(task, { tenantId: other.tenantId, userId: other.as.user })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  await w.run((tx) =>
    tx
      .update(tasks)
      .set({ assignee: { type: 'member', id: randomUUID() } })
      .where(eq(tasks.id, task.id)),
  );
  await expect(w.submit(task)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  const [owner] = await w.run((tx) =>
    tx
      .select({ userId: permissionUserPersonLinks.userId })
      .from(permissionUserPersonLinks)
      .where(eq(permissionUserPersonLinks.employeeId, w.subject.employeeId)),
  );
  await expect(w.submit(task, { userId: owner!.userId })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await w.run(async (tx) => {
    await tx.insert(assignees).values({ tenantId: w.tenantId, taskId: task.id, userId: owner!.userId });
    await tx
      .update(tasks)
      .set({ assignee: { type: 'employee' }, employeeVisible: false })
      .where(eq(tasks.id, task.id));
  });
  await expect(w.submit(task, { userId: owner!.userId })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(await w.counts()).toEqual(before);

  await w.run((tx) =>
    tx.update(tasks).set({ assignee: task.assignee, employeeVisible: true }).where(eq(tasks.id, task.id)),
  );
  await expect(w.submit(task)).resolves.toMatchObject({ body: { status: 'processing' } });
  const after = await w.counts();
  w.policy.inScope = false;
  await expect(w.submit(task)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(await w.counts()).toEqual(after);
  const response = await tenantApi(w.db, { authorize: allowAll }).request(
    'POST',
    `/api/tenant/onboarding/my/integration/tasks/${task.id}/complete`,
    { ...w.as, ifMatch: task.revision, body: { values: {} } },
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: unavailable });
  expect(await w.taskRows(plan.id)).toMatchObject([{ status: 'open', revision: task.revision + 1 }]);
});

it('AC-ON-BE16-09/10 持久消费仅批准，瞬时失败可重试，撤权丢弃后不因恢复权限结算', async () => {
  const w = await fixture('f617b_receipts');
  const { plan, task } = await w.seedFrozenProcess();
  await w.publish();
  await w.submit(task);
  const [binding] = await w.bound();
  await w.decision(binding!.approvalInstanceId, 'returned', 2);
  await w.consume();
  expect(await w.bound()).toMatchObject([{ approvalReceiptResult: null }]);
  await w.decision(binding!.approvalInstanceId, 'approved', 3);
  w.policy.storageDown = true;
  await expect(w.consume()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  expect(await w.bound()).toMatchObject([{ approvalReceiptResult: null }]);
  w.policy.storageDown = false;
  w.policy.field = false;
  await w.consume();
  expect(await w.bound()).toMatchObject([{ approvalReceiptResult: 'discarded', approvalReceiptRevision: 3 }]);
  w.policy.field = true;
  await w.consume();
  expect(await w.taskRows(plan.id)).toMatchObject([{ status: 'open', revision: task.revision + 1 }]);
  await expect(w.submit({ ...task, revision: task.revision + 1 }, { key: 'f617b-approved' })).rejects.toMatchObject(
    inFlight,
  );
});

it('AC-ON-BE16-09 即时批准经持久回执完成，停用类型仍保留旧实例处理能力', async () => {
  const w = await fixture('f617b_instant');
  const { plan, task } = await w.seedFrozenProcess();
  await w.publish();
  w.policy.immediate = true;
  await w.submit(task);
  expect(await w.taskRows(plan.id)).toMatchObject([{ status: 'open' }]);
  const [binding] = await w.bound();
  await w.run((tx) => refreshApprovedDashboardDate(tx, w.ctx(), 'employment', binding!.businessId, '2026-11-24'));
  w.registrations.transfer.enabled = false;
  await Promise.all([w.consume(), w.consume()]);
  expect(await w.bound()).toMatchObject([{ approvalReceiptResult: 'completed', approvalReceiptRevision: 1 }]);
  expect(await w.taskRows(plan.id)).toMatchObject([{ status: 'completed', revision: task.revision + 2 }]);
});

it('AC-ON-BE16-09 可重提与未知关闭失败，明确收口才允许新代和重发', async () => {
  const w = await fixture('f617b_restart');
  const { plan, task } = await w.seedFrozenProcess();
  await w.publish();
  await w.submit(task);
  const [first] = await w.bound();
  await w.decision(first!.approvalInstanceId, 'withdrawn', 2);
  w.policy.resumable = true;
  const nextTask = { ...task, revision: task.revision + 1 };
  await expect(w.submit(nextTask, { key: 'f617b-next' })).rejects.toMatchObject(inFlight);
  w.policy.resumable = false;
  await expect(w.submit(nextTask, { key: 'f617b-next' })).resolves.toMatchObject({ body: { status: 'processing' } });
  const [, current] = await w.bound();
  expect(current).toMatchObject({ launchNo: 2 });
  const terminated = await w.run((tx) => plans.terminateIntegrationPlan(tx, w.ctx(plan.revision), plan.id));
  await expect(w.restart(terminated)).rejects.toMatchObject(inFlight);
  await expect(w.close(task.id, randomUUID())).resolves.toBe('preserved');
  w.policy.closeDenied = true;
  await expect(w.close(task.id)).resolves.toBe('preserved');
  await expect(w.restart(terminated)).rejects.toMatchObject(inFlight);
  w.policy.closeDenied = false;
  w.policy.resumable = true;
  await expect(w.close(task.id)).resolves.toBe('preserved');
  await expect(w.restart(terminated)).rejects.toMatchObject(inFlight);
  w.policy.resumable = false;
  await w.decision(current!.approvalInstanceId, 'cancelled', 2);
  w.policy.wrongCycle = true;
  await expect(w.restart(terminated)).rejects.toMatchObject(inFlight);
  w.policy.wrongCycle = false;
  w.registrations.transfer.enabled = false;
  await expect(w.restart(terminated)).rejects.toMatchObject(unavailable);
  w.registrations.transfer.enabled = true;
  const restarted = await w.restart(terminated);
  expect(restarted.attempt).toBe(2);
  expect(await w.taskRows(restarted.id)).toMatchObject([{ action: task.action, status: 'open', revision: 1 }]);
  expect(await w.bound()).toHaveLength(2);
  await w.decision(current!.approvalInstanceId, 'approved', 3);
  await w.consume();
  expect(await w.taskRows(restarted.id)).toMatchObject([{ status: 'open', revision: 1 }]);
});

it.skipIf(testDbMode() !== 'pg').each([
  { mode: '首发', replay: false },
  { mode: '同键重放', replay: true },
])('AC-ON-BE16-10 PG 员工锁等待期间撤销办理按钮后拒绝$mode', async ({ replay }) => {
  const w = await fixture(replay ? 'f617b-revoke-replay' : 'f617b-revoke-first');
  const { plan, task } = await w.seedFrozenProcess();
  await w.publish();
  const buttonCode = 'BE16.IntegrationComplete';
  const level = 'detail';
  const { tenantId } = w;
  const objectCode = MY_INTEGRATION;
  const profileId = await w.run(async (tx) => {
    const [profile] = await tx
      .insert(permissionProfiles)
      .values({ tenantId, code: 'F617B_COMPLETE', name: '融入办理测试身份' })
      .returning();
    const object = { tenantId, profileId: profile!.id, objectCode };
    await tx.insert(permissionProfileApps).values({
      tenantId,
      profileId: profile!.id,
      appCode: scopeAppOf(objectCode),
    });
    await tx.insert(permissionProfileObjects).values({
      ...object,
      canCreate: false,
      canUpdate: true,
      canDelete: false,
    });
    await tx
      .insert(permissionProfileFields)
      .values(
        ['id', 'revision', 'status'].map((fieldCode) => ({ ...object, fieldCode, canView: true, canEdit: false })),
      );
    await tx.insert(permissionProfileButtons).values({ ...object, buttonCode, level });
    await tx.insert(permissionGrants).values({ tenantId, profileId: profile!.id, userId: w.as.user });
    return profile!.id;
  });
  const authorize = createPermissionAuthorizer(w.db, undefined, () => w.ctx().now);
  const button = { ...w.ctx(), action: 'object.button', resource: buttonResource(objectCode, buttonCode, level) };
  expect(await authorize(button)).toBe(true);
  if (replay) {
    await expect(w.submit(task, { authorize })).resolves.toEqual({
      status: 200,
      body: { id: task.id, revision: task.revision + 1, status: 'processing' },
    });
  }
  const before = await w.counts();
  const [beforeTask] = await w.taskRows(plan.id);
  let pending: Promise<unknown> | undefined;
  try {
    await w.run(async (tx) => {
      await lockEmploymentEmployee(tx, w.ctx(), w.subject.employeeId);
      pending = w.submit(task, { authorize }).catch((error: unknown) => error);
      // 持锁事务此时只持员工行锁。另一连接（会话角色可见全部会话）确认请求事务确实在等该事务，作为撤权屏障。
      const [self] = rowsOf<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`));
      await vi.waitFor(
        async () => {
          const waiters = rowsOf(
            await w.db.execute(sql`SELECT pid FROM pg_stat_activity WHERE datname = current_database()
            AND ${self!.pid}::int = ANY(pg_blocking_pids(pid))`),
          );
          expect(waiters).toHaveLength(1);
        },
        { timeout: 8_000 },
      );
      const removed = await tx
        .delete(permissionProfileButtons)
        .where(
          and(
            eq(permissionProfileButtons.tenantId, tenantId),
            eq(permissionProfileButtons.profileId, profileId),
            eq(permissionProfileButtons.objectCode, objectCode),
            eq(permissionProfileButtons.buttonCode, buttonCode),
            eq(permissionProfileButtons.level, level),
          ),
        )
        .returning({ buttonCode: permissionProfileButtons.buttonCode });
      expect(removed).toEqual([{ buttonCode }]);
    });
  } finally {
    // 屏障断言失败也先释放持锁事务，再等待请求结束。
    await pending;
  }
  expect(await authorize(button)).toBe(false);
  expect(await pending, '员工锁释放后必须按当前按钮权拒绝办理或回执').toMatchObject({
    status: 403,
    code: 'FORBIDDEN',
  });
  expect(await w.counts(), '撤权后的请求不能增加业务单、实例、绑定、成功台账或 outbox').toEqual(before);
  expect(await w.taskRows(plan.id)).toMatchObject([{ status: 'open', revision: beforeTask!.revision }]);
});
