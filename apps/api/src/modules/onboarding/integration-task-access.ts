import { sql, type Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { requirePermission } from '../../authorization.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { isActiveAccount } from '../approval/resolver.js';
import { authorizeInTransaction, getModuleViewableFieldsInTransaction } from '../permission/module-access.js';

export const MY_INTEGRATION = MODULE_OBJECTS.onboardingIntegration.code;
export type MyIntegrationAccess = Pick<TenantRouteDeps, 'authorize' | 'clock'>;

export async function requireMyIntegrationView(tx: Tx, deps: MyIntegrationAccess, ctx: TenantContext) {
  if (!(await isActiveAccount(tx, ctx.tenantId, ctx.userId)))
    throw new AppError('FORBIDDEN', '当前账号不是有效租户成员');
  await requirePermission(authorizeInTransaction(deps.authorize, tx), {
    ...ctx,
    action: 'object.view',
    resource: MY_INTEGRATION,
  });
  const fields = await getModuleViewableFieldsInTransaction(deps, ctx, MY_INTEGRATION, tx);
  if (fields && !fields.has('id')) throw new AppError('FORBIDDEN', '没有查看融入标识的权限');
  return fields;
}

export const myPlanOwnerSql = (ctx: TenantContext) => sql`EXISTS (
  SELECT 1 FROM permission_user_person_links link
  WHERE link.tenant_id = p.tenant_id AND link.employee_id = p.employee_id AND link.user_id = ${ctx.userId}::uuid
)`;

export const myDelegationSql = (ctx: TenantContext) => sql`
  (CASE WHEN t.assignee->>'type' = 'employee' THEN ${myPlanOwnerSql(ctx)} AND t.employee_visible
    ELSE t.employee_visible OR NOT ${myPlanOwnerSql(ctx)} END)
  AND ((p.status = 'active' AND t.status = 'open') OR (p.status <> 'terminated' AND t.status = 'completed'))
  AND EXISTS (
    SELECT 1 FROM onboarding_integration_assignees a
    WHERE a.tenant_id = t.tenant_id AND a.task_id = t.id AND a.user_id = ${ctx.userId}::uuid AND a.active
  )`;
