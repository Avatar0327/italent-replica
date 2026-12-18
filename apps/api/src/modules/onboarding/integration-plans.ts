/**
 * R2-T01 §7.2 融入计划受信端口：生成快照、撤销、重新发起、任务收口。
 * 调用方负责员工与周期授权，并提供可信的匹配事实。
 */
import {
  and,
  desc,
  employmentBusinessObjects,
  eq,
  inArray,
  onboardingIntegrationAssignees as assignees,
  onboardingIntegrationPlans as plans,
  onboardingIntegrationTaskPool as pool,
  onboardingIntegrationTasks as tasks,
  pgErrorCode,
  sql,
  type Tx,
} from '@italent/db';
import {
  canRestartIntegrationPlan,
  canTerminateIntegrationPlan,
  integrationCarriedTaskKeys,
  integrationPlanAfterSettle,
  integrationReminderDays,
  integrationTaskStartStatus,
  tenantLocalDate,
} from '@italent/domain';
import { recordAudit } from '../../audit/record.js';
import { auditActor } from '../../system-actor.js';
import { AppError } from '../../errors.js';
import { assertRevision } from '../employment/context.js';
import { lockEmploymentEmployee, rowsOf } from '../employment/record-store.js';
import type { BusinessContext } from '../job/context.js';
import { integrationProcessCategoryEnabled, integrationProcessUnavailable } from './integration-pool-input.js';
import {
  activeProcessCycle,
  requireProcessRestart,
  requirePublishedIntegrationProcess,
} from './integration-process-lifecycle.js';
import type { IntegrationProcessRegistrations } from './integration-process-adapter.js';
import { integrationDate, type IntegrationMatchFacts } from './integration-schemes-input.js';
import { matchIntegrationScheme, type SchemeView } from './integration-schemes-read.js';
import { isMentorAssignee } from './integration-assignee.js';
import { lockIntegrationPlan, lockIntegrationStaff, lockIntegrationTask } from './integration-task-lock.js';
import { dispatchNewIntegrationTasks, INTEGRATION_PLAN_AUDIT, mentorFailures } from './integration-task-start.js';

type PlanRow = typeof plans.$inferSelect;
type TaskRow = typeof tasks.$inferSelect;
type TaskInsert = typeof tasks.$inferInsert;

export interface StartIntegrationPlanInput {
  readonly staffId: string;
  readonly facts: IntegrationMatchFacts;
  readonly origin: 'manual' | 'auto';
  readonly sourceBusinessId?: string;
  /** 自动发起的幂等键：同一周期同键只生成一次（§3.3）。 */
  readonly startKey?: string;
}

const conflict = (reason: string, message: string) => new AppError('CONFLICT', message, { reason });
function receipt(plan: PlanRow, taskCount: number, replayed = false) {
  const { id, staffId, attempt, status, revision } = plan;
  const failures = mentorFailures(plan);
  return { id, staffId, attempt, status, revision, taskCount, replayed, ...(failures.length ? { failures } : {}) };
}

async function audit(tx: Tx, ctx: BusinessContext, action: string, plan: PlanRow, before: unknown, after: unknown) {
  await recordAudit(tx, {
    tenantId: ctx.tenantId,
    actorUserId: auditActor(ctx.userId),
    commandId: ctx.commandId,
    occurredAt: ctx.now,
    action: `onboarding.integration_plan.${action}`,
    objectType: INTEGRATION_PLAN_AUDIT,
    objectId: plan.id,
    before,
    after,
  });
}

async function readCycle(tx: Tx, tenantId: string, staffId: string) {
  const [cycle] = rowsOf<{ employeeId: string; entryOn: string }>(
    await tx.execute(sql`
    SELECT employee_id AS "employeeId", entry_date::text AS "entryOn" FROM employment_cycles
    WHERE tenant_id = ${tenantId} AND id = ${staffId}`),
  );
  if (!cycle) throw new AppError('NOT_FOUND', '任职周期不存在');
  return cycle;
}

async function frozenTasks(
  tx: Tx,
  ctx: BusinessContext,
  cycle: Awaited<ReturnType<typeof readCycle>> & { staffId: string },
  scheme: SchemeView,
  registrations: IntegrationProcessRegistrations,
) {
  const { tenantId } = ctx;
  const { entryOn } = cycle;
  const poolIds = [...new Set(scheme.stages.flatMap((stage) => stage.tasks.map((task) => task.poolTaskId)))];
  const items = poolIds.length
    ? await tx
        .select()
        .from(pool)
        .where(and(eq(pool.tenantId, tenantId), inArray(pool.id, poolIds)))
        .orderBy(pool.id)
        .for('share')
    : [];
  const processTypes = new Set<string>();
  for (const item of items) {
    if (item.processApprovalType === null) continue;
    if (!item.enabled || !integrationProcessCategoryEnabled(item.category))
      throw integrationProcessUnavailable('execution');
    processTypes.add(item.processApprovalType);
  }
  for (const type of processTypes) await requirePublishedIntegrationProcess(tx, tenantId, type, registrations);
  if (processTypes.size && !(await activeProcessCycle(tx, ctx, cycle)))
    throw conflict('INTEGRATION_CYCLE_INACTIVE', '当前任职周期不可办理融入业务');
  const byId = new Map(items.map((item) => [item.id, item]));
  return scheme.stages.flatMap((stage, stageIndex) =>
    stage.tasks.map((task, index): Omit<TaskInsert, 'tenantId' | 'planId' | 'status'> => {
      const item = byId.get(task.poolTaskId);
      if (!item) throw conflict('INTEGRATION_POOL_TASK_MISSING', '方案引用的任务池条目不存在');
      return {
        taskKey: task.id!,
        stageKey: stage.id!,
        stageSequence: stageIndex + 1,
        stageName: stage.name,
        sequence: index + 1,
        poolTaskId: item.id,
        name: item.name,
        description: item.description,
        category: item.category,
        action:
          item.processApprovalType !== null
            ? { type: 'process', approvalType: item.processApprovalType }
            : {
                assessmentType: item.assessmentType,
                assessmentName: item.assessmentName,
                formFields: item.formFields,
              },
        assignee: task.assignee,
        employeeVisible: task.employeeVisible,
        reminderDays: integrationReminderDays(task.reminder, scheme.reminder),
        startOn: integrationDate(entryOn, task.start),
        dueOn: integrationDate(entryOn, task.due),
      };
    }),
  );
}

async function insertPlan(tx: Tx, values: typeof plans.$inferInsert) {
  try {
    const [plan] = await tx.insert(plans).values(values).returning();
    return plan!;
  } catch (error) {
    if (pgErrorCode(error) !== '23505') throw error;
    throw conflict('INTEGRATION_PLAN_ACTIVE', '该任职周期已有进行中的融入计划');
  }
}

/** 开始日期已到（含当天）的任务立即未完成，其余等调度开启（§7.2）。 */
const withStatus = (rows: Omit<TaskInsert, 'tenantId' | 'planId' | 'status'>[], today: string) =>
  rows
    .filter(({ assignee }) => !isMentorAssignee(assignee))
    .map((row) => ({ ...row, status: integrationTaskStartStatus(row.startOn, today) }));

async function insertAndDispatch(tx: Tx, ctx: BusinessContext, plan: PlanRow, rows: TaskInsert[], today: string) {
  const inserted = rows.length ? await tx.insert(tasks).values(rows).returning() : [];
  return dispatchNewIntegrationTasks(tx, ctx, plan, inserted, today);
}

/** 来源业务必须属于该周期员工；库级复合外键兜底，这里先给出可读的 409（不依赖 23503 回滚整个事务）。 */
async function requireOwnBusiness(tx: Tx, tenantId: string, employeeId: string, businessId?: string) {
  if (!businessId) return;
  const [row] = await tx
    .select({ id: employmentBusinessObjects.id })
    .from(employmentBusinessObjects)
    .where(
      and(
        eq(employmentBusinessObjects.tenantId, tenantId),
        eq(employmentBusinessObjects.employeeId, employeeId),
        eq(employmentBusinessObjects.id, businessId),
      ),
    );
  if (!row) throw conflict('INTEGRATION_SOURCE_BUSINESS_MISMATCH', '来源业务不属于该任职周期的员工');
}

export async function startIntegrationPlan(
  tx: Tx,
  ctx: BusinessContext,
  input: StartIntegrationPlanInput,
  registrations: IntegrationProcessRegistrations = {},
) {
  const { tenantId } = ctx;
  const cycle = await readCycle(tx, tenantId, input.staffId);
  await lockEmploymentEmployee(tx, ctx, cycle.employeeId);
  await lockIntegrationStaff(tx, tenantId, input.staffId);
  await requireOwnBusiness(tx, tenantId, cycle.employeeId, input.sourceBusinessId);
  const history = await tx
    .select()
    .from(plans)
    .where(and(eq(plans.tenantId, tenantId), eq(plans.staffId, input.staffId)))
    .orderBy(desc(plans.attempt));
  const same = input.startKey ? history.find(({ startKey }) => startKey === input.startKey) : undefined;
  if (same) return receipt(same, await countTasks(tx, tenantId, same.id), true);
  if (history[0]) {
    const reason = history[0].status === 'active' ? 'INTEGRATION_PLAN_ACTIVE' : 'INTEGRATION_PLAN_EXISTS';
    throw conflict(reason, '该任职周期已有融入计划，终止后请重新发起');
  }
  // 先按任职事实匹配方案，同优先级并列由匹配内核报 409（DEC-017 同口径，不兜底）。
  const scheme = await matchIntegrationScheme(tx, tenantId, input.facts);
  if (!scheme) throw conflict('INTEGRATION_SCHEME_NOT_MATCHED', '没有匹配的融入方案');
  const today = tenantLocalDate(ctx.now, ctx.timezone);
  const rows = withStatus(
    await frozenTasks(tx, ctx, { ...cycle, staffId: input.staffId }, scheme, registrations),
    today,
  );
  const plan = await insertPlan(tx, {
    tenantId,
    employeeId: cycle.employeeId,
    staffId: input.staffId,
    sourceBusinessId: input.sourceBusinessId ?? null,
    schemeId: scheme.id,
    schemeRevision: scheme.revision,
    entryOn: cycle.entryOn,
    attempt: 1,
    origin: input.origin,
    startKey: input.startKey ?? null,
    snapshot: scheme as unknown as Record<string, unknown>,
    startedAt: ctx.now,
    createdBy: ctx.userId,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  });
  const dispatch = await insertAndDispatch(
    tx,
    ctx,
    plan,
    rows.map((row) => ({
      ...row,
      tenantId,
      planId: plan.id,
      createdAt: ctx.now,
      updatedAt: ctx.now,
    })),
    today,
  );
  await audit(tx, ctx, 'start', plan, null, { ...receipt(plan, rows.length), dispatch });
  return receipt(plan, rows.length);
}

async function countTasks(tx: Tx, tenantId: string, planId: string) {
  const [row] = rowsOf<{ count: number }>(
    await tx.execute(sql`SELECT count(*)::int AS count FROM onboarding_integration_tasks
      WHERE tenant_id = ${tenantId} AND plan_id = ${planId}`),
  );
  return row!.count;
}

/** 撤销：只对进行中计划生效；未完成任务终止，已完成任务及成果保留（§7.2）。 */
export async function terminateIntegrationPlan(tx: Tx, ctx: BusinessContext, planId: string) {
  const { tenantId, now } = ctx;
  const plan = await lockIntegrationPlan(tx, tenantId, planId);
  if (!canTerminateIntegrationPlan(plan.status)) {
    const reason = plan.status === 'completed' ? 'INTEGRATION_PLAN_COMPLETED' : 'INTEGRATION_PLAN_TERMINATED';
    throw conflict(reason, plan.status === 'completed' ? '已完成的融入计划不能撤销' : '融入计划已终止');
  }
  assertRevision(ctx.expectedRevision, plan.revision);
  const closing = sql`SELECT id FROM onboarding_integration_tasks
    WHERE tenant_id = ${tenantId} AND plan_id = ${plan.id} AND status IN ('scheduled', 'open')`;
  await tx
    .update(assignees)
    .set({ active: false })
    .where(and(eq(assignees.tenantId, tenantId), sql`${assignees.taskId} IN (${closing})`));
  await tx
    .update(tasks)
    .set({ status: 'terminated', revision: sql`${tasks.revision} + 1`, updatedAt: now })
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.planId, plan.id), inArray(tasks.status, ['scheduled', 'open'])));
  const [ended] = await tx
    .update(plans)
    .set({ status: 'terminated', endedAt: now, revision: plan.revision + 1, updatedAt: now })
    .where(and(eq(plans.tenantId, tenantId), eq(plans.id, plan.id)))
    .returning();
  const result = receipt(ended!, await countTasks(tx, tenantId, plan.id));
  await audit(tx, ctx, 'terminate', ended!, receipt(plan, result.taskCount), result);
  return result;
}

/**
 * 重新发起：用原计划的方案快照生成新 attempt。已完成任务按方案任务稳定标识保留并引用原成果，
 * 其余任务沿用原日期、按当日重开；不重新启动已完成的外部流程（§7.2）。
 */
export async function restartIntegrationPlan(
  tx: Tx,
  ctx: BusinessContext,
  planId: string,
  registrations: IntegrationProcessRegistrations = {},
) {
  const { tenantId, now } = ctx;
  const previous = await lockIntegrationPlan(tx, tenantId, planId, ctx);
  if (!canRestartIntegrationPlan(previous.status)) {
    const reason = previous.status === 'active' ? 'INTEGRATION_PLAN_ACTIVE' : 'INTEGRATION_PLAN_COMPLETED';
    throw conflict(reason, previous.status === 'active' ? '进行中的融入计划需先撤销' : '已完成的融入计划无需重新发起');
  }
  assertRevision(ctx.expectedRevision, previous.revision);
  const [latest] = await tx
    .select({ attempt: plans.attempt })
    .from(plans)
    .where(and(eq(plans.tenantId, tenantId), eq(plans.staffId, previous.staffId)))
    .orderBy(desc(plans.attempt))
    .limit(1);
  if (latest!.attempt !== previous.attempt) throw conflict('INTEGRATION_PLAN_NOT_LATEST', '只能重新发起最新一次计划');

  const old = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.planId, previous.id)))
    .orderBy(tasks.stageSequence, tasks.sequence, tasks.id);
  await requireProcessRestart(tx, ctx, previous, old, registrations);
  const kept = integrationCarriedTaskKeys(old);
  const today = tenantLocalDate(now, ctx.timezone);
  const plan = await insertPlan(tx, {
    tenantId,
    employeeId: previous.employeeId,
    staffId: previous.staffId,
    sourceBusinessId: previous.sourceBusinessId,
    schemeId: previous.schemeId,
    schemeRevision: previous.schemeRevision,
    entryOn: previous.entryOn,
    attempt: previous.attempt + 1,
    origin: 'manual',
    snapshot: previous.snapshot,
    startedAt: now,
    createdBy: ctx.userId,
    createdAt: now,
    updatedAt: now,
  });
  const rows = old
    .filter(({ assignee }) => !isMentorAssignee(assignee))
    .map((task) => carry(task, plan.id, kept.has(task.taskKey), today, now));
  const dispatch = await insertAndDispatch(tx, ctx, plan, rows, today);
  const result = receipt(plan, rows.length);
  await audit(tx, ctx, 'restart', plan, receipt(previous, old.length), { ...result, dispatch });
  return result;
}

function carry(task: TaskRow, planId: string, done: boolean, today: string, now: Date): TaskInsert {
  const {
    id,
    planId: _plan,
    status: _status,
    completedAt,
    result,
    revision: _revision,
    assessmentId: _assessment,
    assessmentReceiptAt: _receipt,
    ...frozen
  } = task;
  return {
    ...frozen,
    planId,
    status: done ? 'completed' : integrationTaskStartStatus(task.startOn, today),
    completedAt: done ? completedAt : null,
    result: done ? result : null,
    carriedFromTaskId: done ? id : null,
    createdAt: now,
    updatedAt: now,
  };
}

/** 任务收口：仅未完成（open）任务可完成；计划内全部任务完成后计划成为已完成。 */
export async function settleIntegrationTask(
  tx: Tx,
  ctx: BusinessContext,
  taskId: string,
  result: Readonly<Record<string, unknown>> = {},
) {
  const locked = await lockIntegrationTask(tx, ctx.tenantId, taskId, ctx);
  if (locked.task.action?.type === 'process') throw integrationProcessUnavailable('execution');
  return settleLockedIntegrationTask(tx, ctx, locked, result);
}

export async function settleLockedIntegrationTask(
  tx: Tx,
  ctx: BusinessContext,
  { plan, task }: Awaited<ReturnType<typeof lockIntegrationTask>>,
  result: Readonly<Record<string, unknown>>,
  options?: { readonly auditFormValues: boolean },
) {
  const { tenantId, now } = ctx;
  const taskId = task.id;
  if (plan.status !== 'active') throw conflict('INTEGRATION_PLAN_NOT_ACTIVE', '融入计划已结束');
  if (task.status !== 'open') throw conflict('INTEGRATION_TASK_NOT_OPEN', '融入任务当前不可完成');
  assertRevision(ctx.expectedRevision, task.revision);
  await tx
    .update(tasks)
    .set({ status: 'completed', completedAt: now, result, revision: task.revision + 1, updatedAt: now })
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)));
  const statuses = await tx
    .select({ status: tasks.status })
    .from(tasks)
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.planId, plan.id)));
  const next = mentorFailures(plan).length
    ? 'active'
    : integrationPlanAfterSettle(statuses.map(({ status }) => status));
  if (next === 'completed') {
    await tx
      .update(plans)
      .set({ status: 'completed', endedAt: now, revision: plan.revision + 1, updatedAt: now })
      .where(and(eq(plans.tenantId, tenantId), eq(plans.id, plan.id)));
  }
  const after = { id: plan.id, taskId, planStatus: next };
  const taskRevision = task.revision + 1;
  await audit(
    tx,
    ctx,
    'settle',
    plan,
    {
      taskStatus: task.status,
      taskRevision: task.revision,
      ...(options?.auditFormValues ? { formValues: task.result } : {}),
    },
    {
      ...after,
      taskStatus: 'completed',
      taskRevision,
      ...(options?.auditFormValues ? { formValues: result } : {}),
    },
  );
  return { ...after, taskRevision };
}
