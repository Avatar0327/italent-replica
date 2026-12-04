/**
 * 离职 / 退休“指定日期”职责转交的到期执行（R2-T09b DT-R3，规格 30）：挂在任职生效定时任务里，紧跟菜单到期转交
 * （duty-transfer/scheduler.ts）。到期 = 转交时机为指定日期、日期 ≤ 租户本地今天、离职单已通过 / 已保存但未落地（approved）、
 * 还没有转交执行行（联动执行行保证至多一次，重跑幂等）、且表单带了转交计划。
 * 一人一个事务，与离职 / 调动同一参与人锁（被占用的本轮跳过 skipLocked，下轮再办）；复用离职转交的同一执行函数
 * （executeExitDutyTransfer → applyDutyTransfer → executeDutyItem，DEC-431① 单一入口），转交生效日 = 指定日期（DT-R7）。
 * 单个子项失败只记 duty_failed，不影响其余；非业务异常整人回滚、记入本轮 errors，下轮重试。
 */
import { sql, withTenant, type Db } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import { runErrorCode, type DutyTransferRun } from '../duty-transfer/scheduler.js';
import { executeExitDutyTransfer } from './exit-duty-transfer.js';
import { rowsOf } from './record-store.js';
import { lockTransferParticipants } from './transfer-locks.js';
import type { EmploymentContext } from './types.js';

const EXITS_PER_PAGE = 100;

interface DueExit {
  readonly businessId: string;
  readonly employeeId: string;
}

const dueState = (tenantId: string, today: string) => sql`
  e.tenant_id=${tenantId} AND e.duty_transfer_timing='specified_date' AND e.duty_transfer_date<=${today}::date
  AND (SELECT s.state FROM employment_state_events s WHERE s.tenant_id=e.tenant_id AND s.business_id=e.business_id
    ORDER BY s.event_no DESC LIMIT 1) = 'approved'`;

/** 清空计划保留历史版本，须先取最新版本再判断有没有职责。 */
const pendingPlan = sql`EXISTS (
    SELECT 1 FROM transfer_linkage_duties d
    WHERE d.tenant_id=e.tenant_id AND d.version_id=(
      SELECT v.id FROM transfer_linkage_versions v
      WHERE v.tenant_id=e.tenant_id AND v.business_id=e.business_id
      ORDER BY v.version_no DESC LIMIT 1
    )
  )
  AND NOT EXISTS (SELECT 1 FROM transfer_linkage_runs r WHERE r.tenant_id=e.tenant_id AND r.business_id=e.business_id)`;

/** DEC-1041：按不随改期变化的业务单 ID 推进，忙锁跳过的单由下一轮重扫。 */
async function* dueExits(db: Db, tenantId: string, today: string, pageSize: number) {
  for (let after: string | null = null; ;) {
    const cursor: string | null = after;
    const page: DueExit[] = await withTenant(db, tenantId, async (tx) =>
      rowsOf<DueExit>(
        await tx.execute(sql`SELECT e.business_id AS "businessId", e.employee_id AS "employeeId"
          FROM exit_requests e WHERE ${dueState(tenantId, today)} AND ${pendingPlan}
            ${cursor ? sql`AND e.business_id>${cursor}::uuid` : sql``}
          ORDER BY e.business_id LIMIT ${pageSize}`),
      ),
    );
    if (!page.length) return;
    after = page.at(-1)!.businessId;
    yield* page;
  }
}

export async function runDueExitDutyTransfers(
  db: Db,
  tenant: { readonly id: string; readonly timezone: string },
  now: Date,
  commandId: string,
  pageSize = EXITS_PER_PAGE,
): Promise<DutyTransferRun> {
  const today = tenantLocalDate(now, tenant.timezone);
  const ctx: EmploymentContext = {
    tenantId: tenant.id,
    userId: SYSTEM_USER_ID,
    timezone: tenant.timezone,
    now,
    commandId,
    expectedRevision: 0,
  };
  const run = { completed: 0, failed: 0, skippedLocked: 0, errors: [] as DutyTransferRun['errors'][number][] };
  for await (const exit of dueExits(db, tenant.id, today, pageSize)) {
    try {
      const outcome = await withTenant(db, tenant.id, (tx) => runOne(tx, ctx, exit, today));
      if (outcome === 'busy') run.skippedLocked += 1;
      else {
        run.completed += outcome.completed;
        run.failed += outcome.failed;
      }
    } catch (error) {
      run.errors.push({ employeeId: exit.employeeId, code: runErrorCode(error) });
    }
  }
  return run;
}

async function runOne(
  tx: Parameters<Parameters<typeof withTenant>[2]>[0],
  ctx: EmploymentContext,
  exit: DueExit,
  today: string,
) {
  const lock = await lockTransferParticipants(tx, ctx, exit.employeeId, [], { skipLocked: true });
  if (lock !== 'acquired') return 'busy' as const;
  // 锁后重读状态和日期；是否已有执行行及最新计划是否清空，由同一事务的 applyDutyTransfer 复核。
  const [still] = rowsOf<{ date: string }>(
    await tx.execute(sql`SELECT e.duty_transfer_date::text AS date FROM exit_requests e
      WHERE e.business_id=${exit.businessId}::uuid AND ${dueState(ctx.tenantId, today)}`),
  );
  if (!still) return { completed: 0, failed: 0 };
  const items = await executeExitDutyTransfer(
    tx,
    ctx,
    { businessId: exit.businessId, employeeId: exit.employeeId, dutyTransferTiming: 'specified_date' },
    'confirmed',
    still.date,
  );
  const completed = items.filter((item) => item.status === 'succeeded').length;
  return { completed, failed: items.length - completed };
}
