import { sql, type Tx } from '@italent/db';
import { buttonResource, EMPLOYEE_STATUS, ENTRY_STATUS, tenantLocalDate } from '@italent/domain';
import { requirePermission } from '../../authorization.js';
import { AppError } from '../../errors.js';
import type { TenantContext } from '../../tenant-context.js';
import { isActiveAccount } from '../approval/resolver.js';
import { ENTRY_LIKE_KINDS } from '../employment/employee-status.js';
import type { EmploymentRecord } from '../employment/types.js';
import { findCurrentRecord, rowsOf } from '../employment/read-model.js';
import { lockEmploymentEmployee } from '../employment/record-store.js';
import type { BusinessContext } from '../job/context.js';
import { authorizeInTransaction, getModuleViewableFieldsInTransaction } from '../permission/module-access.js';
import { requireObjectWrite } from '../permission/object-write.js';
import { integrationMissing } from './integration-task-lock.js';
import {
  currentRecordSql,
  PLAN_OBJECT,
  planScopes,
  planVisibleSql,
  requirePlanView,
} from './integration-views-access.js';
import type { MyIntegrationAccess } from './integration-task-access.js';

export const integrationActions = {
  start: ['IntegrationStart', 'list_row', 'create'],
  startBatch: ['IntegrationStartBatch', 'list', 'create'],
  terminate: ['IntegrationTerminate', 'detail', 'update'],
  restart: ['IntegrationRestart', 'detail', 'update'],
  syncTaskText: ['IntegrationSyncTaskText', 'detail', 'update'],
  remind: ['IntegrationRemind', 'detail', 'update'],
} as const;

export type IntegrationCommandAction = keyof typeof integrationActions;

export const integrationConflict = (reason: string, message: string) => new AppError('CONFLICT', message, { reason });
export const integrationDenied = (error: unknown) =>
  error instanceof AppError && (error.status === 403 || error.status === 404);

export async function requireIntegrationAction(
  tx: Tx,
  deps: MyIntegrationAccess,
  ctx: TenantContext,
  action: IntegrationCommandAction,
) {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  if (!(await isActiveAccount(tx, ctx.tenantId, ctx.userId))) throw new AppError('FORBIDDEN', '账号已失效');
  await requirePlanView(authorize, ctx);
  const [button, level, operation] = integrationActions[action];
  const text = action === 'syncTaskText' ? { name: true, description: true } : {};
  await requireObjectWrite(authorize, ctx, { objectCode: PLAN_OBJECT, operation, payload: text });
  await requirePermission(authorize, {
    ...ctx,
    action: 'object.button',
    resource: buttonResource(PLAN_OBJECT, `BE16.${button}`, level),
  });
  const fields = await getModuleViewableFieldsInTransaction(deps, ctx, PLAN_OBJECT, tx);
  const required = operation === 'create' ? ['cycleId', 'id', 'revision', 'status'] : ['id', 'revision', 'status'];
  if (fields && ![...required, ...Object.keys(text)].every((field) => fields.has(field)))
    throw new AppError('FORBIDDEN', '没有执行融入操作所需的字段权限');
}

/** 首次、重放、回查和动作视图使用同一周期定位器。员工锁内再读范围，防止调动后按旧部门写入。 */
export async function integrationCycle(
  tx: Tx,
  deps: MyIntegrationAccess,
  ctx: BusinessContext,
  id: string,
  lock = false,
) {
  const today = tenantLocalDate(ctx.now, ctx.timezone);
  const query = async () => {
    const scope = await planScopes(tx, deps, ctx);
    const visible = planVisibleSql(scope);
    const [cycle] = rowsOf<{ employeeId: string; kind: string; entryOn: string }>(
      await tx.execute(sql`SELECT c.employee_id AS "employeeId", c.entry_type AS kind, c.entry_date::text AS "entryOn"
        FROM employment_cycles c ${currentRecordSql(today)}
        WHERE c.tenant_id = ${ctx.tenantId} AND c.id = ${id}::uuid AND ${visible}`),
    );
    if (!cycle) throw integrationMissing();
    return cycle;
  };
  let cycle = await query();
  const employee = lock ? await lockEmploymentEmployee(tx, ctx, cycle.employeeId) : undefined;
  if (lock) cycle = await query();
  const current = await findCurrentRecord(tx, ctx.tenantId, cycle.employeeId, today);
  return { ...cycle, employee, current, active: integrationCycleIsActive(current, id, cycle, today), today };
}

export function integrationCycleIsActive(
  current: EmploymentRecord | null,
  staffId: string,
  cycle: { entryOn: string; kind: string },
  today: string,
) {
  return (
    current?.staffId === staffId &&
    cycle.entryOn <= today &&
    ENTRY_LIKE_KINDS.some((kind) => kind === cycle.kind) &&
    [EMPLOYEE_STATUS.probation, EMPLOYEE_STATUS.regular, EMPLOYEE_STATUS.informal].some(
      (status) => status === current.employeeStatus,
    ) &&
    current.entryStatus !== ENTRY_STATUS.cancelled
  );
}

export function requireActiveIntegrationCycle(active: boolean) {
  if (!active) throw integrationConflict('INTEGRATION_CYCLE_INACTIVE', '当前任职周期不可办理融入业务');
}
