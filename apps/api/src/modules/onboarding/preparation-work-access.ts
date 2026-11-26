import { and, eq, onboardingEntryCases, type Tx } from '@italent/db';
import { buttonResource, EMPLOYEE_STATUS, ENTRY_STATUS, MODULE_OBJECTS, tenantLocalDate } from '@italent/domain';
import { requirePermission } from '../../authorization.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import { EMPLOYMENT_OBJECT } from '../employment/context.js';
import { loadEmploymentBusiness } from '../employment/read-model.js';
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
) {
  await requireEntryView(tx, deps, ctx);
  const c = onboardingEntryCases;
  const [stage] = await tx
    .select()
    .from(c)
    .where(and(eq(c.tenantId, ctx.tenantId), eq(c.currentBusinessId, id)));
  if (!stage || stage.state === 'deleted') throw new AppError('NOT_FOUND', '待入职阶段不存在');
  if (access === 'write') await lockEmploymentEmployee(tx, ctx, stage.employeeId);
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
