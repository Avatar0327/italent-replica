import { sql } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import { finalExecutionDateSql, QUEUE_SHIFTED_KINDS } from './activation-store.js';
import { operationKey, plannedEffectiveDate } from './timeline.js';
import type { EmploymentContext } from './types.js';

/**
 * DEC-195：未落地调动与离职（设计 §5.0 D-9）投影到最终执行日期，重复改期始终取原计划日，再按操作序号比较。
 * 最终执行日期只用 activation-store.ts `finalExecutionDateSql`（domain execution-order.ts 的镜像）。
 */
export function pendingAfterSource(
  ctx: EmploymentContext,
  source: { businessId: string | undefined; effectiveDate: SQL },
  target: { businessId: SQL; kind: SQL; effectiveDate: SQL },
): SQL {
  const planned = plannedEffectiveDate(ctx.tenantId, target.businessId, target.effectiveDate);
  const today = tenantLocalDate(ctx.now, ctx.timezone);
  const executionDate = finalExecutionDateSql(target.kind, planned, today, QUEUE_SHIFTED_KINDS);
  const sourcePlanned = source.businessId
    ? plannedEffectiveDate(ctx.tenantId, sql`${source.businessId}::uuid`, source.effectiveDate)
    : source.effectiveDate;
  // 正在保存的直接业务 / 预览尚无操作事件，仍视为同日最新操作，不能改写在前的申请。
  const sourceKey = source.businessId ? operationKey(ctx.tenantId, sql`${source.businessId}::uuid`) : sql`NULL`;
  return sql`(${executionDate},${planned},${operationKey(ctx.tenantId, target.businessId)})
    > (${source.effectiveDate},${sourcePlanned},${sourceKey})`;
}
