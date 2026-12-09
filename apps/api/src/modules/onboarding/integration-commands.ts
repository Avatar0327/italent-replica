import { and, eq, sql, type Tx } from '@italent/db';
import { recordAudit } from '../../audit/record.js';
import { AppError } from '../../errors.js';
import { withdraw } from '../approval/actions.js';
import { schedulerAwareContext } from '../approval/context.js';
import { activeInstanceOf, loadInstance } from '../approval/store.js';
import { notifyMessage } from '../approval/notifications.js';
import { loadAssessment, saveAssessment } from '../employment/assessment-store.js';
import { requireAssessmentResubmitRight } from '../employment/assessment-access.js';
import { assertRevision } from '../employment/context.js';
import { rowsOf } from '../employment/read-model.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { BusinessContext } from '../job/context.js';
import { resolveIntegrationAssignees } from './integration-assignee.js';
import {
  integrationConflict,
  integrationCycle,
  integrationDenied,
  requireActiveIntegrationCycle,
  requireIntegrationAction,
  type IntegrationCommandAction,
} from './integration-commands-access.js';
import { restartIntegrationPlan, startIntegrationPlan, terminateIntegrationPlan } from './integration-plans.js';
import { AmbiguousIntegrationScheme } from './integration-schemes-read.js';
import type { IntegrationProcessRegistrations } from './integration-process-adapter.js';
import type { MyIntegrationAccess } from './integration-task-access.js';
import { integrationMissing, lockIntegrationPlan, lockIntegrationTask } from './integration-task-lock.js';
import { INTEGRATION_PLAN_AUDIT } from './integration-task-start.js';
import { onboardingIntegrationPlans as plans, onboardingIntegrationTasks as tasks } from '@italent/db';

export type IntegrationTarget = { readonly id: string; readonly revision: number };
type Access = Awaited<ReturnType<typeof integrationCycle>>;
type Plan = typeof plans.$inferSelect;
type Task = typeof tasks.$inferSelect;

export async function integrationCommandTarget(
  tx: Tx,
  deps: MyIntegrationAccess,
  ctx: BusinessContext,
  action: IntegrationCommandAction,
  id: string,
  lock = false,
) {
  const plan =
    action === 'start' || action === 'startBatch'
      ? undefined
      : await findCommandPlan(tx, ctx.tenantId, id, action === 'remind');
  const cycle = await integrationCycle(tx, deps, ctx, plan?.staffId ?? id, lock);
  return { plan, cycle };
}

async function findCommandPlan(tx: Tx, tenantId: string, id: string, task: boolean) {
  const [plan] = await tx
    .select()
    .from(plans)
    .where(
      and(
        eq(plans.tenantId, tenantId),
        task
          ? sql`EXISTS (SELECT 1 FROM onboarding_integration_tasks t WHERE t.tenant_id = ${tenantId}
      AND t.plan_id = ${plans.id} AND t.id = ${id}::uuid)`
          : eq(plans.id, id),
      ),
    );
  if (!plan) throw integrationMissing();
  return plan;
}

export async function createIntegrationPlan(
  tx: Tx,
  ctx: BusinessContext,
  id: string,
  cycle: Access,
  checkRevision: boolean,
  registrations: IntegrationProcessRegistrations = {},
) {
  requireActiveIntegrationCycle(cycle.active);
  if (checkRevision) assertRevision(ctx.expectedRevision, cycle.employee!.revision);
  const current = cycle.current!;
  const fields = current.fields;
  if (!fields.departmentId) throw integrationConflict('INTEGRATION_SCHEME_NOT_MATCHED', '没有匹配的融入方案');
  // §9.3 的公司来自该周期确认入职时留下的待入职合同快照。
  const [contract] = rowsOf<{ company: string | null }>(
    await tx.execute(sql`
    SELECT o.payload->'before'->>'contractCompanyId' AS company FROM employment_outbox o
    JOIN employment_records r ON r.tenant_id = o.tenant_id AND r.id = o.business_id
    WHERE o.tenant_id = ${ctx.tenantId} AND r.staff_id = ${id}::uuid
      AND o.event_type = 'employment.entry.contract_release' AND o.payload->'meta'->>'reason' = 'complete'
    ORDER BY o.created_at DESC, o.id DESC LIMIT 1`),
  );
  return startIntegrationPlan(
    tx,
    ctx,
    {
      staffId: id,
      origin: 'manual',
      sourceBusinessId: current.id,
      facts: {
        orgId: fields.departmentId,
        employType: fields.employType,
        employmentForm: fields.employmentForm,
        employmentType: fields.employmentType,
        postId: fields.postId,
        sequenceId: fields.sequenceId,
        place: fields.place,
        changeType: current.changeType,
        contractCompanyId: contract?.company ?? null,
      },
    },
    registrations,
  );
}

export async function notifyIntegrationStartFailure(tx: Tx, ctx: BusinessContext, id: string, error: unknown) {
  if (!(error instanceof AmbiguousIntegrationScheme)) return false;
  for (const recipientUserId of error.recipients)
    await notifyMessage(
      tx,
      ctx,
      { businessType: 'onboarding_integration_start_failure', businessId: id },
      {
        recipientUserId,
        templateCode: 'onboarding_integration_start_ambiguous',
      },
    );
  return true;
}

/** 仅沿现有流程的发起人撤回资格；若节点或当前权限禁止撤回，保留旧考核关联供重发检查。 */
export async function withdrawIntegrationAssessments(
  tx: Tx,
  deps: TenantRouteDeps,
  ctx: BusinessContext,
  planId: string,
) {
  const rows = await tx
    .select({ id: tasks.assessmentId })
    .from(tasks)
    .where(and(eq(tasks.tenantId, ctx.tenantId), eq(tasks.planId, planId), eq(tasks.status, 'terminated')))
    .orderBy(tasks.id);
  for (const { id } of rows) {
    if (!id) continue;
    const instance = await activeInstanceOf(tx, ctx.tenantId, 'probation_assessment', id, false);
    if (instance?.initiatorUserId !== ctx.userId) continue;
    try {
      await requireAssessmentResubmitRight(tx, deps, ctx, id);
      await tx.transaction(async (savepoint) => {
        // 沿用审批引擎的锁序：调用方已锁员工，先锁考核单，再锁审批实例。
        const assessment = await loadAssessment(savepoint, ctx.tenantId, id, true);
        const locked = await loadInstance(savepoint, ctx.tenantId, instance.id, true);
        const approvalCtx = schedulerAwareContext({ ...ctx, expectedRevision: locked.revision });
        await withdraw(savepoint, approvalCtx, locked.id);
        if (locked.status === 'returned' && assessment.status === 'rejected')
          await saveAssessment(savepoint, ctx, assessment, { status: 'cancelled' }, 'cancelled');
      });
    } catch (error) {
      if (!integrationDenied(error) && !(error instanceof AppError && error.status === 409)) throw error;
    }
  }
}

export async function hasUnclosedIntegrationAssessment(tx: Tx, tenantId: string, planId: string) {
  const [row] = rowsOf(
    await tx.execute(sql`SELECT 1 FROM onboarding_integration_tasks t
    JOIN employment_probation_assessments a ON a.tenant_id = t.tenant_id AND a.id = t.assessment_id
    WHERE t.tenant_id = ${tenantId} AND t.plan_id = ${planId} AND t.status <> 'completed'
      AND a.status IN ('in_review','rejected') LIMIT 1`),
  );
  return !!row;
}

async function syncText(tx: Tx, ctx: BusinessContext, plan: Plan, targets: readonly IntegrationTarget[]) {
  if (plan.status !== 'active') throw integrationConflict('INTEGRATION_PLAN_NOT_ACTIVE', '融入计划已结束');
  assertRevision(ctx.expectedRevision, plan.revision);
  const { tenantId, now } = ctx;
  const rows = rowsOf<
    Pick<Task, 'id' | 'revision' | 'name' | 'description' | 'status'> & {
      nextName: string;
      nextDescription: string | null;
    }
  >(
    await tx.execute(sql`SELECT t.id, t.revision, t.name, t.description, t.status,
      pool.name AS "nextName", pool.description AS "nextDescription" FROM onboarding_integration_tasks t
    JOIN onboarding_integration_task_pool pool ON pool.tenant_id=t.tenant_id AND pool.id=t.pool_task_id
    WHERE t.tenant_id = ${tenantId} AND t.plan_id = ${plan.id}
      AND t.id IN (${sql.join(
        targets.map(({ id }) => sql`${id}::uuid`),
        sql`,`,
      )}) FOR UPDATE OF t`),
  );
  if (rows.length !== targets.length) throw integrationMissing();
  const revisions = new Map(targets.map(({ id, revision }) => [id, revision]));
  for (const row of rows) {
    if (row.status !== 'open' && row.status !== 'scheduled')
      throw integrationConflict('INTEGRATION_TASK_ENDED', '已结束的任务不能同步');
    assertRevision(revisions.get(row.id)!, row.revision);
    const after = { name: row.nextName, description: row.nextDescription };
    await tx
      .update(tasks)
      .set({ ...after, revision: row.revision + 1, updatedAt: now })
      .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, row.id)));
    await recordAudit(tx, {
      tenantId,
      actorUserId: ctx.userId,
      commandId: ctx.commandId,
      occurredAt: now,
      action: 'onboarding.integration_plan.sync_task_text',
      objectType: INTEGRATION_PLAN_AUDIT,
      objectId: plan.id,
      before: { taskId: row.id, name: row.name, description: row.description },
      after: { taskId: row.id, ...after },
    });
  }
  const revision = plan.revision + 1;
  await tx
    .update(plans)
    .set({ revision, updatedAt: now })
    .where(and(eq(plans.tenantId, tenantId), eq(plans.id, plan.id)));
  return { id: plan.id, revision, status: plan.status };
}

export async function integrationRemindUsers(tx: Tx, plan: Plan, task: Task, today: string) {
  if (plan.status !== 'active' || task.status !== 'open') return [];
  const { users } = await resolveIntegrationAssignees(tx, plan, task, today);
  if (!users?.length) return [];
  return rowsOf<{ userId: string }>(
    await tx.execute(sql`
    SELECT user_id AS "userId" FROM onboarding_integration_assignees WHERE tenant_id = ${plan.tenantId}
    AND task_id = ${task.id} AND active AND user_id IN (${sql.join(
      users.map((id) => sql`${id}::uuid`),
      sql`,`,
    )})
  `),
  ).map(({ userId }) => userId);
}

async function remind(tx: Tx, ctx: BusinessContext, id: string, today: string) {
  const { plan, task } = await lockIntegrationTask(tx, ctx.tenantId, id);
  assertRevision(ctx.expectedRevision, task.revision);
  const users = await integrationRemindUsers(tx, plan, task, today);
  if (!users.length) throw integrationConflict('INTEGRATION_TASK_NOT_REMINDABLE', '融入任务当前无可催办人');
  for (const recipientUserId of users)
    await notifyMessage(
      tx,
      ctx,
      { businessType: 'onboarding_integration_task', businessId: task.id },
      {
        recipientUserId,
        templateCode: 'onboarding_integration_remind',
      },
    );
  await recordAudit(tx, {
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    commandId: ctx.commandId,
    occurredAt: ctx.now,
    action: 'onboarding.integration_plan.remind',
    objectType: INTEGRATION_PLAN_AUDIT,
    objectId: plan.id,
    before: null,
    after: { taskId: id },
  });
  return { id, revision: task.revision, status: task.status };
}

export async function executeIntegrationCommand(
  tx: Tx,
  ctx: BusinessContext,
  action: IntegrationCommandAction,
  id: string,
  target: Awaited<ReturnType<typeof integrationCommandTarget>>,
  tasksToSync: readonly IntegrationTarget[],
  registrations: IntegrationProcessRegistrations = {},
) {
  const { cycle } = target;
  requireActiveIntegrationCycle(cycle.active);
  if (action === 'start') return createIntegrationPlan(tx, ctx, id, cycle, false, registrations);
  if (action === 'remind') return remind(tx, ctx, id, cycle.today);
  const plan = await lockIntegrationPlan(tx, ctx.tenantId, id);
  if (action === 'syncTaskText') return syncText(tx, ctx, plan, tasksToSync);
  if (action === 'terminate') return terminateIntegrationPlan(tx, ctx, id);
  if (await hasUnclosedIntegrationAssessment(tx, ctx.tenantId, id))
    throw integrationConflict('INTEGRATION_ASSESSMENT_IN_FLIGHT', '原融入考核尚未收口');
  return restartIntegrationPlan(tx, ctx, id, registrations);
}

export async function visibleIntegrationTarget(
  tx: Tx,
  deps: MyIntegrationAccess,
  ctx: BusinessContext,
  action: IntegrationCommandAction,
  id: string,
) {
  const { cycle } = await integrationCommandTarget(tx, deps, ctx, action, id);
  if (!cycle.active) throw integrationMissing();
}

export async function allowedIntegrationAction(
  tx: Tx,
  deps: MyIntegrationAccess,
  ctx: BusinessContext,
  action: IntegrationCommandAction,
) {
  try {
    await requireIntegrationAction(tx, deps, ctx, action);
    return true;
  } catch (error) {
    if (!integrationDenied(error)) throw error;
    return false;
  }
}
