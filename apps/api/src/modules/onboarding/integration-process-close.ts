import { and, eq, sql, onboardingIntegrationTasks as tasks, type Tx } from '@italent/db';
import type { BusinessContext } from '../job/context.js';
import type { IntegrationProcessRegistrations } from './integration-process-adapter.js';
import { closeBoundIntegrationProcess } from './integration-process-lifecycle.js';

/**
 * F-617 §5：计划终止后，逐个融入办理任务收口原业务。调用方已锁员工并终止计划；
 * 每个任务的现权、发起人与撤回资格由适配器判定，不满足时只保留绑定，不冒用系统身份。
 */
export async function closeIntegrationProcesses(
  tx: Tx,
  ctx: BusinessContext,
  planId: string,
  registrations: IntegrationProcessRegistrations,
  reason: 'terminate' | 'exit',
) {
  const rows = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, ctx.tenantId),
        eq(tasks.planId, planId),
        eq(tasks.status, 'terminated'),
        sql`${tasks.action}->>'type' = 'process'`,
      ),
    )
    .orderBy(tasks.id);
  for (const { id } of rows) await closeBoundIntegrationProcess(tx, ctx, id, registrations, reason);
}
