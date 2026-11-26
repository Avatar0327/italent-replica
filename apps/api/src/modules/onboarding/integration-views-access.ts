import { sql, type Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import { requirePermission, type Authorizer } from '../../authorization.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { EMPLOYMENT_OBJECT } from '../employment/context.js';
import { employmentVisibilitySql } from '../employment/visibility.js';
import { resolveModuleScopeInTransaction, type ModuleScope } from '../permission/module-access.js';
import { SCHEME_ROOT } from './integration-schemes-access.js';

export const PLAN_ROOT = SCHEME_ROOT;
export const PLAN_OBJECT = MODULE_OBJECTS.onboardingIntegration.code;
type AccessDeps = Pick<TenantRouteDeps, 'authorize' | 'clock'>;
export interface PlanScopes {
  readonly employment: ModuleScope;
  readonly integration: ModuleScope;
}

export const planMissing = () => new AppError('NOT_FOUND', '融入计划不存在');

/** 融入视图需要任职记录与融入对象的查看权；缺任一对象即 403，不暴露计划是否存在。 */
export async function requirePlanView(authorize: Authorizer, ctx: TenantContext) {
  await requirePermission(authorize, { ...ctx, action: 'object.view', resource: EMPLOYMENT_OBJECT });
  await requirePermission(authorize, { ...ctx, action: 'object.view', resource: PLAN_OBJECT });
}

export async function planScopes(tx: Tx, deps: AccessDeps, ctx: TenantContext): Promise<PlanScopes> {
  const [employment, integration] = await Promise.all([
    resolveModuleScopeInTransaction(deps, ctx, tx, EMPLOYMENT_OBJECT),
    resolveModuleScopeInTransaction(deps, ctx, tx, PLAN_OBJECT),
  ]);
  return { employment, integration };
}

/** 周期当前（最新）任职记录的部门与状态；视图的范围判断与未发起判断共用。 */
export const CURRENT_RECORD = sql`LEFT JOIN LATERAL (
  SELECT r.department_id, r.employee_status FROM employment_records r
  WHERE r.tenant_id = c.tenant_id AND r.staff_id = c.id ORDER BY r.start_date DESC, r.id DESC LIMIT 1
) AS cur ON true`;

/** 两个对象的数据范围同时满足（fail-closed）；谓词在分页与计数之前使用，须配合 CURRENT_RECORD（别名 c / cur）。 */
export function planVisibleSql(scopes: PlanScopes): SQL {
  const columns = { employee: sql`c.employee_id`, department: sql`cur.department_id` };
  return sql`(${employmentVisibilitySql(scopes.employment, columns)}
    AND ${employmentVisibilitySql(scopes.integration, columns)})`;
}
