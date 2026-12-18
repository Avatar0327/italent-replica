import { employmentPropagationCommands, sql, type Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { rowsOf } from './record-store.js';
import type { EmploymentContext } from './types.js';

type Command = typeof employmentPropagationCommands.$inferInsert;
export type PropagationTrigger = Command['trigger'];
type Details = Pick<Command, 'kind' | 'trigger' | 'changes' | 'config' | 'untilDate' | 'untilOrder'>;

export async function beginPropagationCommand(
  tx: Tx,
  ctx: EmploymentContext,
  source: { businessId: string; employeeId: string; effectiveDate: string },
  details: Details,
) {
  const [point] = rowsOf<{ seq: string; order: number; version: number }>(
    await tx.execute(sql`
      SELECT nextval('employment_origin_seq')::text AS seq, t.sort_order AS "order", p.version_no AS version
      FROM employment_timeline t
      JOIN LATERAL (
        SELECT version_no FROM employment_payload_versions
        WHERE tenant_id=t.tenant_id AND employee_id=t.employee_id AND business_id=t.record_id
        ORDER BY version_no DESC LIMIT 1
      ) p ON true
      WHERE t.tenant_id=${ctx.tenantId} AND t.employee_id=${source.employeeId}::uuid
        AND t.record_id=${source.businessId}::uuid AND t.start_date=${source.effectiveDate}::date
    `),
  );
  if (!point) throw new AppError('SERVICE_UNAVAILABLE', '传播命令的来源位置或载荷版本不可用');
  return async (targetCount: number) => {
    await tx.insert(employmentPropagationCommands).values({
      ...details,
      tenantId: ctx.tenantId,
      employeeId: source.employeeId,
      seq: BigInt(point.seq),
      sourceBusinessId: source.businessId,
      sourceVersionNo: point.version,
      sourceRecordId: source.businessId,
      sourcePointDate: source.effectiveDate,
      sourcePointOrder: point.order,
      targetCount,
      commandId: ctx.commandId,
      actorUserId: ctx.userId,
      createdAt: ctx.now,
    });
  };
}
