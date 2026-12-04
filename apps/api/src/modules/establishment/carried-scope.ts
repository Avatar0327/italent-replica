import { sql, type Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { AppError } from '../../errors.js';
import { isActiveAccount } from '../approval/resolver.js';
import { employmentCreator } from '../employment/context.js';
import type { EmploymentContext } from '../employment/types.js';
import { scopeAppOf } from '../permission/module-access.js';
import { capacityScopeChecks } from '../permission/module-capacity-authorization.js';
import { authorizeOrgResult } from '../permission/org-result-scope.js';
import { resolveDataScope } from '../permission/scope-resolver.js';
import { rowsOf, type CapacityScopeChecks } from './store.js';

/** 到期或迟到时可能落到新上级。后台端口只按原业务经办人当前范围查上级，组织调整按申请人。 */
export async function deferredCarriedScope(
  tx: Tx,
  ctx: EmploymentContext,
  businessId: string,
  today: string,
): Promise<CapacityScopeChecks> {
  const [owner] = rowsOf<{ userId: string | null; adjustment: boolean }>(
    await tx.execute(sql`
      SELECT coalesce(a.created_by, ${employmentCreator(ctx.tenantId, sql`${businessId}::uuid`, true)}) AS "userId",
             a.id IS NOT NULL AS adjustment
      FROM (SELECT ${businessId}::uuid AS business_id) b
      LEFT JOIN org_adjustment_transfer_items i ON i.tenant_id=${ctx.tenantId} AND i.created_business_id=b.business_id
      LEFT JOIN org_adjustments a ON a.tenant_id=i.tenant_id AND a.id=i.adjustment_id
    `),
  );
  if (!owner?.userId || !(await isActiveAccount(tx, ctx.tenantId, owner.userId))) {
    throw new AppError('NOT_FOUND', '编制在该时点不存在');
  }
  const actor = { ...ctx, userId: owner.userId };
  const scopeOf = (objectCode: string) =>
    resolveDataScope(tx, { ...actor, appCode: scopeAppOf(objectCode), asOf: today, objectCode });
  const checks = capacityScopeChecks(actor, await scopeOf(MODULE_OBJECTS.establishment.code));
  if (!owner.adjustment) return checks;
  const org = await scopeOf(MODULE_OBJECTS.organization.code);
  return {
    ...checks,
    authorizeCapacityLookup: async (tx, orgId) => {
      await authorizeOrgResult(tx, actor, org, orgId, false);
      await checks.authorizeCapacityLookup(tx, orgId);
    },
  };
}
