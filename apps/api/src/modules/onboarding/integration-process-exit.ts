import { sql } from '@italent/db';
import { exitPostEffectHooks } from '../employment/exit-post-effect-hooks.js';
import { rowsOf } from '../employment/read-model.js';
import { closeIntegrationProcesses } from './integration-process-close.js';
import { productionProcessRegistrations } from './integration-process-registry.js';
import { terminateIntegrationPlan } from './integration-plans.js';

/** 离职收口只读确认原业务已被离职联动作废，不做任何授权判断，所以授权器一律拒绝、不会被误用。 */
const exitRegistrations = () =>
  productionProcessRegistrations({ authorize: () => Promise.resolve(false), clock: () => new Date(0) });

exitPostEffectHooks.onEffective(async (tx, ctx, event) => {
  // 离职事务已持有员工锁：从离职单取周期，退休返聘也只终止原周期。
  const [schema] = rowsOf<{ present: boolean }>(
    await tx.execute(sql`SELECT to_regclass('public.onboarding_integration_plans') IS NOT NULL AS present`),
  );
  // DEC-913 的旧结构验收仍会实际生效离职。
  if (!schema?.present) return;
  const [plan] = rowsOf<{ id: string; revision: number }>(
    await tx.execute(sql`
    SELECT p.id, p.revision FROM onboarding_integration_plans p
    JOIN exit_requests e ON e.tenant_id=p.tenant_id AND e.staff_id=p.staff_id AND e.employee_id=p.employee_id
    WHERE p.tenant_id=${ctx.tenantId} AND e.business_id=${event.businessId}::uuid AND p.status='active'`),
  );
  if (!plan) return;
  await terminateIntegrationPlan(tx, { ...ctx, expectedRevision: plan.revision }, plan.id);
  await closeIntegrationProcesses(tx, { ...ctx, expectedRevision: 0 }, plan.id, exitRegistrations(), 'exit');
});
