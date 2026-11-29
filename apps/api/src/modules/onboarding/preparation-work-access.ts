import { and, eq, onboardingEntryCases, sql, type Tx } from '@italent/db';
import { buttonResource, EMPLOYEE_STATUS, ENTRY_STATUS, MODULE_OBJECTS, tenantLocalDate } from '@italent/domain';
import { requirePermission } from '../../authorization.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import { EMPLOYMENT_OBJECT } from '../employment/context.js';
import { loadEmploymentBusiness, rowsOf } from '../employment/read-model.js';
import { lockEmploymentEmployee } from '../employment/record-store.js';
import type { EmploymentContext } from '../employment/types.js';
import {
  authorizeInTransaction,
  getModuleViewableFieldsInTransaction,
  resolveModuleScopeInTransaction,
} from '../permission/module-access.js';
import { requireObjectWrite } from '../permission/object-write.js';

export const PREPARATION = MODULE_OBJECTS.onboardingPreparation.code;
/** 入职详情上的发起 / 催办按钮挂在任职记录对象（R2-T01 §9.2）；办理按钮挂在准备事项对象。 */
export const PREPARATION_BUTTONS = {
  start: { object: EMPLOYMENT_OBJECT, code: 'BE16.PreparationStart', level: 'detail' },
  remind: { object: EMPLOYMENT_OBJECT, code: 'BE16.PreparationRemind', level: 'detail' },
  complete: { object: PREPARATION, code: 'BE16.PreparationComplete', level: 'detail' },
  batch: { object: PREPARATION, code: 'BE16.PreparationCompleteBatch', level: 'list' },
} as const;
export type PreparationAction = keyof typeof PREPARATION_BUTTONS;
type AccessDeps = Pick<TenantRouteDeps, 'authorize' | 'clock'>;
const VIEW_FIELDS = ['id', 'revision', 'status'];
type ReceiptOwner = Pick<EmploymentContext, 'tenantId' | 'userId'>;

/** 入职详情上的发起 / 催办：任职记录与准备事项两个对象都要更新权、按钮权，并能看到回执字段。 */
export async function requirePreparationEntryWrite(
  tx: Tx,
  deps: AccessDeps,
  ctx: EmploymentContext,
  action: 'start' | 'remind',
) {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  const button = PREPARATION_BUTTONS[action];
  for (const objectCode of [EMPLOYMENT_OBJECT, PREPARATION])
    await requireObjectWrite(authorize, ctx, { objectCode, operation: 'update', payload: {} });
  await requirePermission(authorize, {
    ...ctx,
    action: 'object.button',
    resource: buttonResource(button.object, button.code, button.level),
  });
  await requireEntryView(tx, deps, ctx);
}

async function requireEntryView(tx: Tx, deps: AccessDeps, ctx: EmploymentContext) {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  await requirePermission(authorize, { ...ctx, action: 'object.view', resource: EMPLOYMENT_OBJECT });
  await requirePermission(authorize, { ...ctx, action: 'object.view', resource: PREPARATION });
  const fields = await getModuleViewableFieldsInTransaction(deps, ctx, PREPARATION, tx);
  if (fields && !VIEW_FIELDS.every((field) => fields.has(field)))
    throw new AppError('FORBIDDEN', '没有查看准备事项回执的权限');
}

/** 入职详情的准备事项列表：与采集任务同样要求任职记录、准备事项双对象的查看和范围。 */
export async function requirePreparationTarget(
  tx: Tx,
  deps: AccessDeps,
  ctx: EmploymentContext,
  id: string,
  access: 'read' | 'write',
  lock = access === 'write',
) {
  await requireEntryView(tx, deps, ctx);
  const c = onboardingEntryCases;
  const [stage] = await tx
    .select()
    .from(c)
    .where(and(eq(c.tenantId, ctx.tenantId), eq(c.currentBusinessId, id)));
  if (!stage || stage.state === 'deleted') throw new AppError('NOT_FOUND', '待入职阶段不存在');
  if (lock) await lockEmploymentEmployee(tx, ctx, stage.employeeId);
  const [scope, ownScope] = await Promise.all([
    resolveModuleScopeInTransaction(deps, ctx, tx, EMPLOYMENT_OBJECT),
    resolveModuleScopeInTransaction(deps, ctx, tx, PREPARATION),
  ]);
  const today = tenantLocalDate(ctx.now, ctx.timezone);
  const record = await loadEmploymentBusiness(tx, ctx.tenantId, id, today, scope, access);
  const visible = record && (await loadEmploymentBusiness(tx, ctx.tenantId, id, today, ownScope, access));
  if (!visible || visible.employeeId !== stage.employeeId || visible.status !== 'effective')
    throw new AppError('NOT_FOUND', '待入职阶段不存在');
  return {
    stage,
    scope,
    businessRevision: record.revision,
    pending:
      stage.state === 'pending' &&
      record.employeeStatus === EMPLOYEE_STATUS.pendingEntry &&
      record.entryStatus !== ENTRY_STATUS.cancelled,
  };
}

/** 办理人本人读入口：只要准备事项对象的查看权；任务归属由查询按受托记录过滤，非受托人看不到。 */
export async function requirePreparationView(tx: Tx, deps: AccessDeps, ctx: EmploymentContext) {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  await requirePermission(authorize, { ...ctx, action: 'object.view', resource: PREPARATION });
}

/**
 * 办理人本人写入口：准备事项对象的查看 / 更新权与办理按钮，不要求任职记录权限；
 * 任务归属（办理人关系）由办理事务内按受托记录校验，非受托人一律按不存在。
 */
export async function requirePreparationHandler(
  tx: Tx,
  deps: AccessDeps,
  ctx: EmploymentContext,
  action: 'complete' | 'batch',
  values: Record<string, string> = {},
) {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  await requirePermission(authorize, { ...ctx, action: 'object.view', resource: PREPARATION });
  const button = PREPARATION_BUTTONS[action];
  await requireObjectWrite(authorize, ctx, {
    objectCode: PREPARATION,
    operation: 'update',
    payload: { result: values },
  });
  await requirePermission(authorize, {
    ...ctx,
    action: 'object.button',
    resource: buttonResource(button.object, button.code, button.level),
  });
}

/** 只吞“无权 / 不存在”：这是披露字段，不影响准入；其余错误（存储故障等）照常抛出。 */
async function allowed(check: () => Promise<unknown>) {
  try {
    await check();
    return true;
  } catch (error) {
    if (error instanceof AppError && (error.status === 403 || error.status === 404)) return false;
    throw error;
  }
}

/**
 * 入职详情准备清单的可用动作（R2-T01 §9.1）：与发起 / 催办写入口同一套权限和双对象写范围（不加锁，只做判定）；
 * 阶段不在待入职时一律没有动作。动作只是披露，真正的准入仍由写入口在事务内复核。
 */
export async function entryPreparationActions(
  tx: Tx,
  deps: AccessDeps,
  ctx: EmploymentContext,
  id: string,
  pending: boolean,
) {
  const none = { start: false, remind: false };
  if (!pending || !(await allowed(() => requirePreparationTarget(tx, deps, ctx, id, 'write', false)))) return none;
  return {
    start: await allowed(() => requirePreparationEntryWrite(tx, deps, ctx, 'start')),
    remind: await allowed(() => requirePreparationEntryWrite(tx, deps, ctx, 'remind')),
  };
}

/** 本人待办的可用动作：与办理写入口同一套权限；批量办理按钮独立判定。 */
export async function myPreparationActions(tx: Tx, deps: AccessDeps, ctx: EmploymentContext): Promise<string[]> {
  const actions: string[] = [];
  if (await allowed(() => requirePreparationHandler(tx, deps, ctx, 'complete'))) actions.push('complete');
  if (await allowed(() => requirePreparationHandler(tx, deps, ctx, 'batch'))) actions.push('completeBatch');
  return actions;
}

/**
 * 办理回执可否再交给本人（单条 / 批量同键重放、失败后回查，R2-T01 §9.1）：
 * 受托关系仍有效（办理中，或本人已办）、阶段仍为待入职且未取消、账号有效。
 * 任务已因范围变化关闭、受托关系被撤销或改派回收（含他人先办完），或阶段已取消 / 入职后，旧回执不再披露。
 */
export async function isPreparationReceiptVisible(tx: Tx, ctx: ReceiptOwner, taskId: string) {
  const [row] = rowsOf(
    await tx.execute(sql`
    SELECT 1 FROM onboarding_preparation_assignees a
    JOIN tenant_memberships m ON m.tenant_id=a.tenant_id AND m.user_id=a.user_id AND m.status='active'
    JOIN onboarding_preparation_tasks t ON t.tenant_id=a.tenant_id AND t.id=a.task_id AND t.status<>'closed'
    JOIN onboarding_entry_cases c ON c.tenant_id=t.tenant_id AND c.id=t.case_id AND c.state='pending'
    JOIN LATERAL employment_record_status(c.tenant_id,c.current_business_id) s ON true
    WHERE a.tenant_id=${ctx.tenantId} AND a.task_id=${taskId}::uuid AND a.user_id=${ctx.userId}::uuid
      AND a.status IN ('open','completed')
      AND s.employee_status=${EMPLOYEE_STATUS.pendingEntry}
      AND s.entry_status IS DISTINCT FROM ${ENTRY_STATUS.cancelled}
      AND tenant_account_active(a.user_id)
    LIMIT 1`),
  );
  return row !== undefined;
}

export async function requirePreparationReceiptVisible(tx: Tx, ctx: ReceiptOwner, taskId: string) {
  if (!(await isPreparationReceiptVisible(tx, ctx, taskId))) throw new AppError('NOT_FOUND', '待办不存在');
}
