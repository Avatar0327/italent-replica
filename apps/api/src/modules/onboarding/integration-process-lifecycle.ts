import {
  and,
  approvalOutbox,
  desc,
  eq,
  isUuid,
  onboardingIntegrationProcessBindings as bindings,
  onboardingIntegrationTasks as tasks,
  sql,
  type Tx,
} from '@italent/db';
import { APPROVAL_TYPES, isApprovalType, tenantLocalDate } from '@italent/domain';
import { z } from 'zod';
import { recordAudit } from '../../audit/record.js';
import { AppError } from '../../errors.js';
import { loadInstance } from '../approval/store.js';
import { findCurrentRecord, rowsOf } from '../employment/read-model.js';
import type { BusinessContext } from '../job/context.js';
import type { IntegrationPlanRow, IntegrationTaskRow } from './integration-assignee.js';
import {
  integrationConflict,
  integrationCycleIsActive,
  integrationDenied,
  requireActiveIntegrationCycle,
} from './integration-commands-access.js';
import {
  integrationProcessAdapterFor,
  integrationProcessCategoryEnabled,
  integrationProcessUnavailable,
} from './integration-pool-input.js';
import type { IntegrationProcessAdapter, IntegrationProcessRegistrations } from './integration-process-adapter.js';
import { hasPublishedProcess } from './integration-process-registry.js';
import { integrationMissing, lockIntegrationTask } from './integration-task-lock.js';
import { INTEGRATION_PLAN_AUDIT } from './integration-task-start.js';

export type ProcessBinding = typeof bindings.$inferSelect;

const processAction = z.strictObject({ type: z.literal('process'), approvalType: z.string() });
const inFlight = () => integrationConflict('INTEGRATION_PROCESS_IN_FLIGHT', '请在原业务流程上办理或等待收口');

/** 办理与回执只需要读 + 办理端口；终止收口另取 close（见 closeBoundIntegrationProcess）。 */
export function boundProcessAdapter(approvalType: string, registrations: IntegrationProcessRegistrations) {
  const adapter = integrationProcessAdapterFor(approvalType, registrations, 'bound', ['read', 'launch']);
  if (!adapter) throw integrationProcessUnavailable('execution');
  return adapter;
}

export function frozenProcessType(task: IntegrationTaskRow) {
  const action = processAction.safeParse(task.action);
  if (!action.success || !integrationProcessCategoryEnabled(task.category))
    throw integrationProcessUnavailable('execution');
  return action.data.approvalType;
}

export async function requirePublishedIntegrationProcess(
  tx: Tx,
  tenantId: string,
  type: string,
  registrations: IntegrationProcessRegistrations,
) {
  if (!isApprovalType(type) || !integrationProcessAdapterFor(type, registrations, 'launch', ['read']))
    throw integrationProcessUnavailable('execution');
  // §1：这里只核对当前发布版本是否存在，源业务提交端口在锁内按实际快照匹配。
  const published = await hasPublishedProcess(tx, tenantId, type);
  if (!published) throw integrationConflict('APPROVAL_PROCESS_NOT_MATCHED', '没有匹配的已发布审批流程');
}

type Cycle = Pick<IntegrationPlanRow, 'employeeId' | 'staffId'>;

export async function activeProcessCycle(tx: Tx, ctx: BusinessContext, cycle: Cycle) {
  const today = tenantLocalDate(ctx.now, ctx.timezone);
  const [entry] = rowsOf<{ kind: string; entryOn: string }>(
    await tx.execute(sql`SELECT entry_type AS kind, entry_date::text AS "entryOn" FROM employment_cycles
      WHERE tenant_id = ${ctx.tenantId} AND id = ${cycle.staffId} AND employee_id = ${cycle.employeeId}`),
  );
  const current = await findCurrentRecord(tx, ctx.tenantId, cycle.employeeId, today);
  return !!entry && integrationCycleIsActive(current, cycle.staffId, entry, today);
}

const onTask = (tenantId: string, taskId: string) => and(eq(bindings.tenantId, tenantId), eq(bindings.taskId, taskId));

export async function latestProcessBinding(tx: Tx, tenantId: string, taskId: string) {
  const [binding] = await tx
    .select()
    .from(bindings)
    .where(onTask(tenantId, taskId))
    .orderBy(desc(bindings.launchNo))
    .limit(1)
    .for('update');
  return binding;
}

export async function verifiedProcessInstance(
  tx: Tx,
  tenantId: string,
  plan: Cycle,
  approvalType: string,
  adapter: IntegrationProcessAdapter,
  reference: Pick<ProcessBinding, 'approvalInstanceId' | 'businessId' | 'businessType'>,
) {
  if (
    !isApprovalType(approvalType) ||
    reference.businessType !== adapter.businessType ||
    !isUuid(reference.businessId) ||
    !isUuid(reference.approvalInstanceId)
  )
    return;
  // §3：先定位并锁业务单，再锁审批实例。查不到不能据此认定旧实例已关闭。
  try {
    const subject = await adapter.locate(tx, tenantId, reference.businessId);
    if (subject?.employeeId !== plan.employeeId || subject.staffId !== plan.staffId) return;
    const instance = await loadInstance(tx, tenantId, reference.approvalInstanceId, true);
    if (
      instance.approvalType === approvalType &&
      instance.objectCode === APPROVAL_TYPES[approvalType].objectCode &&
      instance.businessType === reference.businessType &&
      instance.businessId === reference.businessId &&
      instance.subjectEmployeeId === plan.employeeId
    )
      return instance;
  } catch (error) {
    if (!(error instanceof AppError && error.code === 'NOT_FOUND')) throw error;
  }
}

async function explicitlyClosed(
  tx: Tx,
  ctx: BusinessContext,
  plan: Cycle,
  task: IntegrationTaskRow,
  binding: ProcessBinding,
  adapter: IntegrationProcessAdapter,
  allowApproved: boolean,
) {
  if (binding.approvalType !== frozenProcessType(task)) return false;
  const instance = await verifiedProcessInstance(tx, ctx.tenantId, plan, binding.approvalType, adapter, binding);
  if (
    !instance ||
    (!['disapproved', 'cancelled', 'withdrawn'].includes(instance.status) &&
      !(allowApproved && instance.status === 'approved'))
  )
    return false;
  try {
    return (await adapter.canResubmit(tx, ctx, binding)) === false;
  } catch (error) {
    if (!integrationDenied(error)) throw error;
    return false;
  }
}

export async function requireProcessRestart(
  tx: Tx,
  ctx: BusinessContext,
  plan: IntegrationPlanRow,
  oldTasks: IntegrationTaskRow[],
  registrations: IntegrationProcessRegistrations,
) {
  const reopening = oldTasks.filter((task) => task.status !== 'completed' && task.action?.type === 'process');
  if (!reopening.length) return;
  if (!(await activeProcessCycle(tx, ctx, plan)))
    throw integrationConflict('INTEGRATION_CYCLE_INACTIVE', '当前任职周期不可办理融入业务');
  // 计划和周期锁由调用方持有；先锁将重开的任务，再逐个判断旧实例。
  for (const task of reopening) {
    const [locked] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.tenantId, ctx.tenantId), eq(tasks.id, task.id)))
      .for('update');
    if (!locked) throw integrationMissing();
    const type = frozenProcessType(locked);
    const binding = await latestProcessBinding(tx, ctx.tenantId, locked.id);
    if (binding) {
      const adapter = integrationProcessAdapterFor(type, registrations, 'bound', ['read']);
      if (!adapter || !(await explicitlyClosed(tx, ctx, plan, locked, binding, adapter, true))) throw inFlight();
    }
    await requirePublishedIntegrationProcess(tx, ctx.tenantId, type, registrations);
  }
}

const startedOutbox = (tenantId: string, commandId: string) =>
  and(
    eq(approvalOutbox.tenantId, tenantId),
    eq(approvalOutbox.commandId, commandId),
    eq(approvalOutbox.objectType, 'approval-instance'),
    eq(approvalOutbox.eventType, 'approval.instance.started'),
  );

export async function authorizeProcessReplay(
  tx: Tx,
  ctx: BusinessContext,
  plan: IntegrationPlanRow,
  task: IntegrationTaskRow,
  adapter: IntegrationProcessAdapter,
) {
  // 回查与重放的唯一授权顺序（DEC-1016）：源审批发起事件和绑定同事务提交，先只用命令 ID 定位该次发起（不读业务单、
  // 实例与试用信息，避免拿最新代给旧回执授权）；再由业务适配器按计划员工范围、原单写范围与原单日期复核现权；
  // 通过后才核对业务单与实例，最后才看任职周期这一状态。范围外与缺绑定同为 404，F-120 统一信封下响应体相同。
  const [row] = await tx
    .select({ binding: bindings })
    .from(bindings)
    .innerJoin(
      approvalOutbox,
      and(startedOutbox(ctx.tenantId, ctx.commandId), eq(approvalOutbox.objectId, bindings.approvalInstanceId)),
    )
    .where(onTask(ctx.tenantId, task.id))
    .limit(1)
    .for('update', { of: bindings });
  if (!row || row.binding.approvalType !== frozenProcessType(task)) throw integrationMissing();
  await adapter.authorizeReceipt(tx, ctx, plan, row.binding);
  const instance = await verifiedProcessInstance(
    tx,
    ctx.tenantId,
    plan,
    row.binding.approvalType,
    adapter,
    row.binding,
  );
  if (!instance || instance.initiatorUserId !== ctx.userId) throw integrationMissing();
  requireActiveIntegrationCycle(await activeProcessCycle(tx, ctx, plan));
}

export async function startBoundIntegrationProcess(
  tx: Tx,
  ctx: BusinessContext,
  plan: IntegrationPlanRow,
  task: IntegrationTaskRow,
  values: Readonly<Record<string, unknown>>,
  registrations: IntegrationProcessRegistrations,
  adapter: IntegrationProcessAdapter,
) {
  if (Object.keys(values).length) throw new AppError('VALIDATION_FAILED', '融入流程入口不接收表单值');
  const { tenantId, userId, commandId, now } = ctx;
  const approvalType = frozenProcessType(task);
  const previous = await latestProcessBinding(tx, tenantId, task.id);
  if (previous && !(await explicitlyClosed(tx, ctx, plan, task, previous, adapter, false))) throw inFlight();
  await requirePublishedIntegrationProcess(tx, tenantId, approvalType, registrations);
  const subject = { employeeId: plan.employeeId, staffId: plan.staffId };
  await adapter.checkDuplicate(tx, ctx, subject);
  const launched = await adapter.launch(tx, ctx, subject);
  const reference = { ...launched, businessType: adapter.businessType };
  const instance = await verifiedProcessInstance(tx, tenantId, plan, approvalType, adapter, reference);
  if (
    !instance ||
    instance.initiatorUserId !== userId ||
    instance.round !== 1 ||
    !['running', 'approved'].includes(instance.status)
  )
    throw integrationProcessUnavailable('execution');
  const [started] = await tx
    .select({ id: approvalOutbox.id })
    .from(approvalOutbox)
    .where(and(startedOutbox(tenantId, commandId), eq(approvalOutbox.objectId, instance.id)))
    .limit(1);
  if (!started) throw integrationProcessUnavailable('execution');

  const launchNo = (previous?.launchNo ?? 0) + 1;
  const revision = task.revision + 1;
  await tx.insert(bindings).values({
    ...reference,
    tenantId,
    taskId: task.id,
    approvalType,
    launchNo,
  });
  await tx
    .update(tasks)
    .set({ revision, updatedAt: now })
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, task.id)));
  await recordAudit(tx, {
    tenantId,
    actorUserId: userId,
    commandId,
    occurredAt: now,
    action: 'onboarding.integration_plan.launch_process',
    objectType: INTEGRATION_PLAN_AUDIT,
    objectId: plan.id,
    before: { taskId: task.id, taskRevision: task.revision },
    after: { taskId: task.id, taskRevision: revision },
  });
  return { id: task.id, revision, status: 'processing' as const };
}

const preserveClose = new Error('保留原流程绑定');
interface BoundProcess {
  plan: Cycle;
  task: IntegrationTaskRow;
  binding: ProcessBinding;
  adapter: IntegrationProcessAdapter;
}

/**
 * F-039 条件守卫 onboarding.integrationProcessWithdraw：只有本人发起、仍在途的流程才按业务原撤回入口的资格收口；
 * 其余终止不进入业务授权。不满足资格（拒绝 / 冲突）保留原绑定。
 */
async function withdrawBoundIntegrationProcess(
  tx: Tx,
  ctx: BusinessContext,
  { plan, task, binding, adapter }: BoundProcess,
  reason: 'terminate' | 'exit',
) {
  try {
    return await tx.transaction(async (savepoint) => {
      if ((await adapter.close(savepoint, ctx, binding, reason)) !== 'closed') throw preserveClose;
      return (await explicitlyClosed(savepoint, ctx, plan, task, binding, adapter, true)) ? 'closed' : 'preserved';
    });
  } catch (error) {
    if (error === preserveClose || integrationDenied(error) || (error instanceof AppError && error.status === 409))
      return 'preserved';
    throw error;
  }
}

/** §5：调用方负责计划终止及现权。原业务和离职接线在 F-617c。 */
export async function closeBoundIntegrationProcess(
  tx: Tx,
  ctx: BusinessContext,
  taskId: string,
  registrations: IntegrationProcessRegistrations,
  reason: 'terminate' | 'exit',
) {
  const { plan, task } = await lockIntegrationTask(tx, ctx.tenantId, taskId, ctx);
  if (plan.status !== 'terminated' || task.status !== 'terminated' || task.action?.type !== 'process')
    return 'preserved';
  const binding = await latestProcessBinding(tx, ctx.tenantId, task.id);
  if (!binding || binding.approvalType !== frozenProcessType(task)) return 'preserved';
  const adapter = integrationProcessAdapterFor(binding.approvalType, registrations, 'bound', ['read', 'close']);
  if (!adapter) return 'preserved';
  const instance = await verifiedProcessInstance(tx, ctx.tenantId, plan, binding.approvalType, adapter, binding);
  if (!instance || (reason === 'terminate' && instance.initiatorUserId !== ctx.userId)) return 'preserved';
  if (await explicitlyClosed(tx, ctx, plan, task, binding, adapter, true)) return 'closed';
  if (!['running', 'returned', 'withdrawn'].includes(instance.status)) return 'preserved';
  return withdrawBoundIntegrationProcess(tx, ctx, { plan, task, binding, adapter }, reason);
}
