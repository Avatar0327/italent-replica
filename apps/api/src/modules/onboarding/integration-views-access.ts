import { sql, type Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import { requirePermission, type Authorizer } from '../../authorization.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { employmentCreator, EMPLOYMENT_OBJECT } from '../employment/context.js';
import { employmentVisibilitySql } from '../employment/visibility.js';
import {
  authorizeInTransaction,
  getModuleViewableFieldsInTransaction,
  resolveModuleScopeInTransaction,
  type ModuleScope,
} from '../permission/module-access.js';
import { POOL_FIELDS } from './integration-pool-access.js';
import { requireSchemeOrgs, SCHEME_FIELDS, SCHEME_ROOT, SCHEME_SETTINGS } from './integration-schemes-access.js';
import { schemeOrgIds } from './integration-schemes-input.js';
import { requirePlanSchemeScope } from './integration-schemes-read.js';

export const PLAN_ROOT = SCHEME_ROOT;
export const PLAN_OBJECT = MODULE_OBJECTS.onboardingIntegration.code;
type AccessDeps = Pick<TenantRouteDeps, 'authorize' | 'clock'>;
export interface PlanScopes {
  readonly tenantId?: string;
  readonly employment: ModuleScope;
  readonly integration: ModuleScope;
}
export interface PlanViewScopes extends PlanScopes {
  readonly employee: ModuleScope;
  readonly tenantId: string;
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
  return { employment, integration, tenantId: ctx.tenantId };
}

/** DEC-967：设置只决定附加配置披露。方案变更范围后，当前方案和发起时的整份范围都须可读。 */
export async function planSettings(
  tx: Tx,
  deps: AccessDeps,
  ctx: TenantContext,
  scope: ModuleScope,
  detail: { schemeId: string; snapshot: Record<string, unknown> },
) {
  const settings = new Set<string>();
  const authorize = authorizeInTransaction(deps.authorize, tx);
  if (!(await authorize({ ...ctx, action: 'admin.other_settings' }))) return settings;
  const visible = await getModuleViewableFieldsInTransaction(deps, ctx, SCHEME_SETTINGS, tx);
  const canView = (fields: readonly [string]) =>
    (!visible || visible.has(fields[0])) &&
    authorize({ ...ctx, action: 'object.view', resource: SCHEME_SETTINGS, fields });
  if (await canView(POOL_FIELDS)) settings.add(POOL_FIELDS[0]);
  if (!(await canView(SCHEME_FIELDS))) return settings;
  const orgs = schemeOrgIds.safeParse(detail.snapshot.orgIds);
  if (!orgs.success) return settings;
  try {
    requireSchemeOrgs(scope, orgs.data);
    await requirePlanSchemeScope(tx, ctx.tenantId, scope, detail.schemeId);
    settings.add(SCHEME_FIELDS[0]);
  } catch (error) {
    if (!(error instanceof AppError && error.code === 'NOT_FOUND')) throw error;
  }
  return settings;
}

/**
 * 周期所属人员在租户“今日”的当前任职记录（P1-1）：与任职读模型同口径——以 `employment_timeline.valid_during` 命中今日的
 * 那条为准（不取 `start_date` 最大的行：未来生效的调动、转正已写入版本链，但生效前员工仍属原部门与原状态），部门与
 * 人员 / 入职状态取该记录最新的生效快照（任职更正、状态流转追加的版本），没有快照才回落到底表行。按人员而不是按周期
 * 取：在职实习员工未来转正到他部门，新周期生效前员工仍在原部门。只有人员今日没有任何有效记录（确实尚未入职）时，
 * 才退而取最早的未来记录，使待入职员工仍可按入职部门授权可见。`effective` 表示今日有效的正是本周期自己的记录。
 * 视图、详情、审计共用本定位器（别名 c / cur），范围判断与未发起判断因此同口径。
 */
export const currentRecordSql = (today: string) => sql`LEFT JOIN LATERAL (
  SELECT r.id, CASE WHEN snap.id IS NULL THEN r.department_id ELSE snap.department_id END AS department_id,
    st.employee_status, st.entry_status, t.valid_during @> ${today}::date AND t.staff_id = c.id AS effective
  FROM employment_timeline t
  JOIN employment_records r ON r.tenant_id = t.tenant_id AND r.id = t.record_id
  LEFT JOIN LATERAL (
    SELECT p.id, p.department_id FROM employment_payload_versions p
    WHERE p.tenant_id = r.tenant_id AND p.employee_id = r.employee_id AND p.business_id = r.id AND p.is_record_snapshot
    ORDER BY p.version_no DESC LIMIT 1
  ) snap ON true
  LEFT JOIN LATERAL employment_record_status(r.tenant_id, r.id) st ON true
  WHERE t.tenant_id = c.tenant_id AND t.employee_id = c.employee_id AND NOT isempty(t.valid_during)
    AND (t.valid_during @> ${today}::date OR t.start_date > ${today}::date)
  ORDER BY (t.valid_during @> ${today}::date) DESC, t.start_date, t.sort_order DESC LIMIT 1
) AS cur ON true`;

/** F-087〔20〕五视图和详情在任职与融入范围内再按员工范围筛选，字段是否获授权不影响行范围。 */
export function planVisibleSql(scopes: PlanScopes | PlanViewScopes): SQL {
  const columns = { employee: sql`c.employee_id`, department: sql`cur.department_id` };
  const employee =
    'employee' in scopes
      ? employmentVisibilitySql(scopes.employee, {
          ...columns,
          creator: employmentCreator(scopes.tenantId, columns.employee),
        })
      : sql`true`;
  const record = scopes.tenantId ? { creator: employmentCreator(scopes.tenantId, sql`cur.id`, true) } : {};
  return sql`(${employmentVisibilitySql(scopes.employment, { ...columns, ...record })}
    AND ${employmentVisibilitySql(scopes.integration, columns)} AND ${employee})`;
}

/** 对计划别名 p 的自足谓词（详情与审计用）：自带周期与当前记录连接，口径同 planVisibleSql。 */
export function planVisibleForPlanSql(scopes: PlanScopes, today: string): SQL {
  return sql`EXISTS (SELECT 1 FROM employment_cycles c ${currentRecordSql(today)}
    WHERE c.tenant_id = p.tenant_id AND c.id = p.staff_id AND ${planVisibleSql(scopes)})`;
}
