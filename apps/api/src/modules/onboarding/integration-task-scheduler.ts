import {
  and,
  eq,
  lte,
  onboardingIntegrationPlans as plans,
  onboardingIntegrationTasks as tasks,
  pgErrorCode,
  sql,
  withTenant,
  type Db,
  type Tx,
} from '@italent/db';
import { AppError } from '../../errors.js';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import { activeTenants, type TenantRow } from '../employment/active-tenants.js';
import { tagTenant } from '../employment/slot-monitor.js';
import { tryLockEmployee } from './employee-try-lock.js';
import { tryLockIntegrationStaff } from './integration-task-lock.js';
import { integrationOpeningDay, openScheduledIntegrationTask } from './integration-task-start.js';

const PAGE_SIZE = 100;
type OpeningCursor = { readonly startOn: string; readonly id: string };

function dueTasks(tx: Tx, tenantId: string, day: string, after: OpeningCursor | undefined) {
  return tx
    .select({ id: tasks.id, startOn: tasks.startOn, employeeId: plans.employeeId, staffId: plans.staffId })
    .from(tasks)
    .innerJoin(plans, and(eq(plans.tenantId, tasks.tenantId), eq(plans.id, tasks.planId)))
    .where(
      and(
        eq(tasks.tenantId, tenantId),
        eq(tasks.status, 'scheduled'),
        eq(plans.status, 'active'),
        lte(tasks.startOn, day),
        after && sql`(${tasks.startOn}, ${tasks.id}) > (${after.startOn}::date, ${after.id}::uuid)`,
      ),
    )
    .orderBy(tasks.startOn, tasks.id)
    .limit(PAGE_SIZE);
}

const errorCode = (error: unknown) =>
  error instanceof AppError ? error.code : (pgErrorCode(error) ?? 'INTERNAL_ERROR');

async function openTenantTasks(db: Db, tenant: TenantRow, now: Date, onError: (error: unknown) => void) {
  const day = integrationOpeningDay(now, tenant.timezone);
  if (!day) return;
  let after: OpeningCursor | undefined;
  for (;;) {
    const page = await withTenant(db, tenant.id, (tx) => dueTasks(tx, tenant.id, day, after));
    for (const task of page) {
      try {
        await withTenant(db, tenant.id, async (tx) => {
          // §7.2 / §8：先员工，再周期、计划和任务；忙锁留给下一轮，当前时间槽继续翻页。
          if (!(await tryLockEmployee(tx, tenant.id, task.employeeId))) return;
          if (!(await tryLockIntegrationStaff(tx, tenant.id, task.staffId))) return;
          await openScheduledIntegrationTask(
            tx,
            {
              tenantId: tenant.id,
              timezone: tenant.timezone,
              userId: SYSTEM_USER_ID,
              now,
              commandId: `be16-integration-open:${task.id}`,
              expectedRevision: 0,
            },
            task.id,
          );
        });
      } catch (error) {
        // 整个候选事务回滚时保留 scheduled，下一轮再从队首读；提交结果未知也由持久状态判定。
        onError(tagTenant(new Error(`融入任务开启未确认（${task.id}，${errorCode(error)}）`), tenant.id));
      }
    }
    if (page.length < PAGE_SIZE) return;
    after = page.at(-1)!;
  }
}

/** R2-T01 §8：未来任务开启是生产轮询步骤，与自动发起和到期提醒设置无关。 */
export async function runIntegrationOpeningSlot(db: Db, clock: () => Date, onError: (error: unknown) => void) {
  const now = clock();
  for await (const tenant of activeTenants(db, null)) {
    try {
      await openTenantTasks(db, tenant, now, onError);
    } catch (error) {
      onError(tagTenant(new Error(`融入任务候选扫描失败（${tenant.id}，${errorCode(error)}）`), tenant.id));
    }
  }
}
