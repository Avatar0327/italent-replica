import { sql, type IntegrationPoolCategory, type Tx } from '@italent/db';
import { buttonResource, tenantLocalDate } from '@italent/domain';
import { z } from 'zod';
import { requirePermission } from '../../authorization.js';
import { runCommand, type CommandResult } from '../../commands.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { rowsOf } from '../employment/read-model.js';
import type { BusinessContext } from '../job/context.js';
import { authorizeInTransaction } from '../permission/module-access.js';
import { requireObjectWrite } from '../permission/object-write.js';
import { settleLockedIntegrationTask } from './integration-plans.js';
import { checkIntegrationPoolAction } from './integration-pool-input.js';
import { assertRevision } from '../employment/context.js';
import { integrationConflict, requireActiveIntegrationCycle } from './integration-commands-access.js';
import {
  closeIntegrationTodos,
  requireIntegrationAssessment,
  startIntegrationAssessment,
} from './integration-process.js';
import { resolveIntegrationAssignees, type IntegrationTaskRow } from './integration-assignee.js';
import {
  MY_INTEGRATION,
  myDelegationSql,
  requireMyIntegrationView,
  type MyIntegrationAccess,
} from './integration-task-access.js';
import { integrationMissing, lockIntegrationTask } from './integration-task-lock.js';
import { launchProcessRegistrations } from './integration-process-registry.js';
import type { IntegrationProcessAdapter, IntegrationProcessRegistrations } from './integration-process-adapter.js';
import {
  activeProcessCycle,
  authorizeProcessReplay,
  boundProcessAdapter,
  frozenProcessType,
  startBoundIntegrationProcess,
} from './integration-process-lifecycle.js';

export { closeBoundIntegrationProcess } from './integration-process-lifecycle.js';

export const INTEGRATION_FORM_COMMAND = 'POST /api/tenant/onboarding/my/integration/tasks/:id/complete';

async function requireFormFields(tx: Tx, deps: MyIntegrationAccess, ctx: TenantContext) {
  const fields = await requireMyIntegrationView(tx, deps, ctx);
  if (fields && !['revision', 'status'].every((field) => fields.has(field)))
    throw new AppError('FORBIDDEN', '没有查看融入办理表单或回执的权限');
  const authorize = authorizeInTransaction(deps.authorize, tx);
  await requireObjectWrite(authorize, ctx, {
    objectCode: MY_INTEGRATION,
    operation: 'update',
    payload: {},
  });
  await requirePermission(authorize, {
    ...ctx,
    action: 'object.button',
    resource: buttonResource(MY_INTEGRATION, 'BE16.IntegrationComplete', 'detail'),
  });
  return { authorize, fields };
}

async function requireFormDelegation(tx: Tx, ctx: TenantContext, id: string, lock: boolean) {
  const [allowed] = rowsOf(
    await tx.execute(sql`
    SELECT a.user_id FROM onboarding_integration_assignees a
    JOIN onboarding_integration_tasks t ON t.tenant_id = a.tenant_id AND t.id = a.task_id
    JOIN onboarding_integration_plans p ON p.tenant_id = t.tenant_id AND p.id = t.plan_id
    WHERE a.tenant_id = ${ctx.tenantId} AND a.task_id = ${id}::uuid AND a.user_id = ${ctx.userId}::uuid
      AND a.active AND (${myDelegationSql(ctx)}) ${lock ? sql`FOR UPDATE OF a` : sql``}
  `),
  );
  if (!allowed) throw integrationMissing();
}

type LockedTask = Awaited<ReturnType<typeof lockIntegrationTask>>;

async function requireCurrentDelegation(tx: Tx, ctx: BusinessContext, { plan, task }: LockedTask, lock = true) {
  await requireFormDelegation(tx, ctx, task.id, lock);
  const resolved = await resolveIntegrationAssignees(tx, plan, task, tenantLocalDate(ctx.now, ctx.timezone));
  if (!resolved.users?.includes(ctx.userId)) throw integrationMissing();
}

/** 回执按实际发起人重验融入办理权，调用方已持员工及任务锁。 */
export async function requireBoundIntegrationActor(
  tx: Tx,
  deps: MyIntegrationAccess,
  ctx: BusinessContext,
  locked: LockedTask,
) {
  await requireFormFields(tx, deps, ctx);
  await requireCurrentDelegation(tx, ctx, locked);
}

/**
 * F-039 条件守卫 onboarding.integrationProcessLaunch：只有流程动作任务的命令首次执行才进入业务原入口的创建与提交检查
 * （DEC-1096），表单、测评任务不经过这里。适配器先验员工范围、再验字段写权与按钮，不读默认转正日；
 * 任职周期是状态检查，放在授权之后。
 * 回查与重放不经过这里，由 authorizeProcessReplay 按命令 ID 定位绑定后按原单复核（DEC-1016）。
 */
async function requireIntegrationProcessLaunch(
  tx: Tx,
  ctx: BusinessContext,
  { plan }: LockedTask,
  process: IntegrationProcessAdapter,
) {
  await process.authorizeLaunch(tx, ctx, { employeeId: plan.employeeId, staffId: plan.staffId });
  requireActiveIntegrationCycle(await activeProcessCycle(tx, ctx, plan));
}

async function checkedTask(
  tx: Tx,
  deps: MyIntegrationAccess & { readonly processRegistrations?: IntegrationProcessRegistrations },
  ctx: BusinessContext,
  id: string,
  lock: boolean,
): Promise<LockedTask & { process?: IntegrationProcessAdapter }> {
  await requireFormFields(tx, deps, ctx);
  await requireFormDelegation(tx, ctx, id, false);
  const locked = await lockIntegrationTask(tx, ctx.tenantId, id, lock ? ctx : undefined);
  // 等锁期间权限可能已被撤销：取得员工／计划／任务锁后按现权完整重验，再进入首发或重放（DEC-1016）。
  const { authorize, fields } = await requireFormFields(tx, deps, ctx);
  await requireCurrentDelegation(tx, ctx, locked, lock);
  const { plan, task } = locked;
  // 流程动作这里只解析适配器：首发、重放、回查各自的源业务复核顺序不同，分别在命令首次执行与 authorizeProcessReplay
  if (task.action?.type === 'process')
    return { ...locked, process: boundProcessAdapter(frozenProcessType(task), deps.processRegistrations ?? {}) };
  if (task.action?.assessmentType) await requireIntegrationAssessment(tx, deps, ctx, plan, task);
  else {
    if (fields && !fields.has('formValues')) throw new AppError('FORBIDDEN', '没有查看融入办理表单的权限');
    await requireObjectWrite(authorize, ctx, {
      objectCode: MY_INTEGRATION,
      operation: 'update',
      payload: { formValues: true },
    });
  }
  return locked;
}

/** F-120 回查：流程动作用生产注册表，并按台账命令 ID 定位该次发起的绑定再复核现权（作废行无命令 ID，只验可见）。 */
export async function requireIntegrationFormReceipt(
  tx: Tx,
  deps: MyIntegrationAccess,
  ctx: TenantContext,
  id: string,
  commandId = '',
) {
  const business = { ...ctx, now: deps.clock(), commandId, expectedRevision: 0 };
  const checked = await checkedTask(
    tx,
    { ...deps, processRegistrations: launchProcessRegistrations(deps) },
    business,
    id,
    true,
  );
  if (checked.process && commandId)
    await authorizeProcessReplay(tx, business, checked.plan, checked.task, checked.process);
}

const valuesByKind = { text: z.string(), number: z.number(), boolean: z.boolean(), date: z.iso.date() };

function validatedForm(task: IntegrationTaskRow, values: Record<string, unknown>) {
  if (!task.action || task.action.assessmentType !== null)
    throw new AppError('CONFLICT', '融入任务不是纯表单任务', { reason: 'INTEGRATION_TASK_NOT_FORM' });
  const action = checkIntegrationPoolAction(task.category as IntegrationPoolCategory, {
    type: 'form',
    fields: task.action.formFields,
  });
  if (action.type !== 'form') throw new AppError('CONFLICT', '融入任务不是纯表单任务');
  const shape = Object.fromEntries(
    action.fields.map(({ code, kind, required }) => [
      code,
      required ? valuesByKind[kind] : valuesByKind[kind].optional(),
    ]),
  );
  const result = z.strictObject(shape).safeParse(values);
  if (!result.success) throw new AppError('VALIDATION_FAILED', '融入办理表单字段不合法', result.error.issues);
  return result.data;
}

/** 台账原结果是本任务的流程发起回执（startBoundIntegrationProcess 的返回体），不是别的命令。 */
function isLaunchReceipt({ status, body }: CommandResult, taskId: string) {
  const receipt = body as { id?: unknown; status?: unknown } | null;
  return status === 200 && receipt?.id === taskId && receipt.status === 'processing';
}

export function completeIntegrationForm(
  access: MyIntegrationAccess & Pick<TenantRouteDeps, 'db'>,
  ctx: BusinessContext,
  id: string,
  key: string | undefined,
  values: Record<string, unknown>,
  registrations: IntegrationProcessRegistrations = {},
) {
  const deps = { ...access, processRegistrations: registrations };
  let locked: Awaited<ReturnType<typeof checkedTask>>;
  const authorizeOriginal = async (tx: Tx) => {
    if (locked.process)
      await authorizeProcessReplay(tx, { ...ctx, commandId: key! }, locked.plan, locked.task, locked.process);
  };
  return runCommand(deps.db, ctx, {
    id: key,
    commandType: INTEGRATION_FORM_COMMAND,
    voidRef: id,
    fingerprint: { action: 'integration.complete-form', id, revision: ctx.expectedRevision, values },
    guard: {
      before: async (tx) => {
        locked = await checkedTask(tx, deps, ctx, id, true);
      },
      replayed: authorizeOriginal,
      // 旧键报 409 之前先复核现权，范围外与未用键同为 404（DEC-1016）：本任务的成功发起回执按原命令及绑定复核，
      // 其余（表单回执、别的流程、作废行）按本次流程目标复核；现权通过后才保留原 409
      conflicted: async (tx, original, voided) => {
        const { plan, process } = locked;
        if (!process) return;
        if (!voided && isLaunchReceipt(original, id)) await authorizeOriginal(tx);
        else await process.authorizeLaunch(tx, ctx, { employeeId: plan.employeeId, staffId: plan.staffId });
      },
    },
    execute: async (tx, commandId) => {
      const { plan, task, process } = locked;
      // 默认转正日只在命令首次执行时读取与校验：重放命中台账不会走到这里（DEC-1016）
      if (process) await requireIntegrationProcessLaunch(tx, ctx, locked, process);
      if (process || task.action?.assessmentType) {
        if (plan.status !== 'active' || task.status !== 'open')
          throw integrationConflict('INTEGRATION_TASK_NOT_OPEN', '融入任务当前不可办理');
        assertRevision(ctx.expectedRevision, task.revision);
        return {
          status: 200,
          body: process
            ? await startBoundIntegrationProcess(tx, { ...ctx, commandId }, plan, task, values, registrations, process)
            : await startIntegrationAssessment(tx, deps, { ...ctx, commandId }, plan, task, values),
        };
      }
      const result = await settleLockedIntegrationTask(
        tx,
        { ...ctx, commandId },
        locked,
        validatedForm(locked.task, values),
        { auditFormValues: true },
      );
      await closeIntegrationTodos(tx, ctx.tenantId, id, ctx.userId);
      return { status: 200, body: { id, revision: result.taskRevision, status: 'completed' } };
    },
  });
}
