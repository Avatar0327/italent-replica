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

/**
 * 周期在租户“今日”的当前任职记录（P1-1）：以 `employment_timeline.valid_during` 命中今日的那条为准，不取
 * `start_date` 最大的行——未来生效的调动、转正已写入版本链，但生效前员工仍属原部门与原状态。尚未入职的周期
 * 今日没有有效记录，退而取最早的未来记录（待入职员工仍可按其入职部门授权可见）；`effective` 区分两者。
 * 视图、详情、审计共用本定位器（别名 c / cur），范围判断与未发起判断因此同口径。
 */
export const currentRecordSql = (today: string) => sql`LEFT JOIN LATERAL (
  SELECT r.department_id, r.employee_status, r.entry_status, t.valid_during @> ${today}::date AS effective
  FROM employment_timeline t
  JOIN employment_records r ON r.tenant_id = t.tenant_id AND r.id = t.record_id
  WHERE t.tenant_id = c.tenant_id AND t.staff_id = c.id AND NOT isempty(t.valid_during)
    AND (t.valid_during @> ${today}::date OR t.start_date > ${today}::date)
  ORDER BY (t.valid_during @> ${today}::date) DESC, t.start_date, t.sort_order DESC LIMIT 1
) AS cur ON true`;

/** 两个对象的数据范围同时满足（fail-closed）；谓词在分页与计数之前使用，须配合 currentRecordSql（别名 c / cur）。 */
export function planVisibleSql(scopes: PlanScopes): SQL {
  const columns = { employee: sql`c.employee_id`, department: sql`cur.department_id` };
  return sql`(${employmentVisibilitySql(scopes.employment, columns)}
    AND ${employmentVisibilitySql(scopes.integration, columns)})`;
}

/** 对计划别名 p 的自足谓词（详情与审计用）：自带周期与当前记录连接，口径同 planVisibleSql。 */
export function planVisibleForPlanSql(scopes: PlanScopes, today: string): SQL {
  return sql`EXISTS (SELECT 1 FROM employment_cycles c ${currentRecordSql(today)}
    WHERE c.tenant_id = p.tenant_id AND c.id = p.staff_id AND ${planVisibleSql(scopes)})`;
}
