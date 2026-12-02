import { sql, type orgAdjustmentTransferItems, type Tx } from '@italent/db';
import { loadEmploymentRecord } from '../../employment/read-model.js';
import { rowsOf } from '../../employment/record-store.js';
import type { EmploymentRecord } from '../../employment/types.js';
import type { GroupInput } from '../execution-groups.js';
import { ORG_ITEM_LIMIT } from '../org-items.js';

type Baseline = Pick<
  typeof orgAdjustmentTransferItems.$inferSelect,
  'baseRecordId' | 'baseEmployeeRevision' | 'employeeId' | 'generatedByItemId'
>;

/** §2.5 / §7.5：在已持员工闭包锁的后续组中，仅承认同单分页快照逐条解释的 revision 增量。 */
export async function transferBaseline(
  tx: Tx,
  { tenantId, adjustment, commandId, group }: GroupInput,
  row: Baseline,
  current: EmploymentRecord | null,
  revision: number,
): Promise<EmploymentRecord | null> {
  const steps = revision - row.baseEmployeeRevision;
  if (!current) return null;
  if (current.id === row.baseRecordId) return steps === 0 ? current : null;
  if (row.generatedByItemId !== group.id || steps < 1 || steps > ORG_ITEM_LIMIT) return null;

  // 每段都须从分页写入时的任职快照回到它的复制来源。任职、outbox 与该页游标同事务提交，
  // 命令 ID、分组组织与原始载荷版本共同证明来源。外部写入即使没有换任职 ID，也会多推进一次 revision。
  const [proof] = rowsOf<{ matched: boolean }>(
    await tx.execute(sql`WITH RECURSIVE chain(id, depth) AS (
      SELECT ${current.id}::uuid, 0
      UNION ALL
      SELECT r.inheritance_source_id, c.depth + 1
      FROM chain c
      JOIN employment_records r ON r.tenant_id=${tenantId} AND r.employee_id=${row.employeeId}::uuid AND r.id=c.id
      JOIN employment_payload_versions p ON p.tenant_id=r.tenant_id AND p.employee_id=r.employee_id
        AND p.business_id=r.id AND p.id=r.payload_version_id AND p.source_record_id=r.inheritance_source_id
        AND p.is_record_snapshot
      JOIN employment_outbox e ON e.tenant_id=r.tenant_id AND e.employee_id=r.employee_id
        AND e.business_id=r.id AND e.object_id=r.id AND e.payload_version_id=p.id
        AND e.command_id=${commandId} AND e.event_type='employment.record.create'
      WHERE c.depth<${steps} AND c.id<>${row.baseRecordId}::uuid
        AND r.kind='org_adjustment' AND r.change_type='org_adjustment'
        AND r.start_date=${adjustment.effectiveDate}::date
        AND EXISTS (
          SELECT 1 FROM org_adjustment_org_items i
          WHERE i.tenant_id=r.tenant_id AND i.adjustment_id=${adjustment.id}::uuid AND i.id<>${group.id}::uuid
            AND i.target_org_id::text=e.payload #>> '{meta,organizationId}'
            AND i.exec_phase=2 AND i.add_employment AND i.employment_done>0 AND i.employment_cursor>=r.employee_id
        )
    )
    SELECT EXISTS (SELECT 1 FROM chain WHERE id=${row.baseRecordId}::uuid AND depth=${steps}) AS matched`),
  );
  // 同日入职等业务校验仍使用生成时的任职类型，调动写入仍沿用当前快照。
  return proof?.matched ? loadEmploymentRecord(tx, tenantId, row.baseRecordId, adjustment.effectiveDate) : null;
}
