import { and, eq, orgAdjustmentTransferItems as table, type Tx } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { recordAudit } from '../../../audit/record.js';
import { AppError } from '../../../errors.js';
import { ORG_ADJUSTMENT_LINKAGE_PENDING } from '../../employment/activation-store.js';
import { auditEmployment } from '../../employment/context.js';
import { loadEmploymentRecord } from '../../employment/read-model.js';
import { editEmploymentRecord } from '../../employment/record-edit.js';
import type { EmploymentContext, EmploymentRecord } from '../../employment/types.js';
import { applyTransferCrossLinkage } from '../../transfer/linkage/execute.js';
import { appendLinkageVersion, hasLinkage, latestLinkage } from '../../transfer/linkage/store.js';
import { validateLinkage } from '../../transfer/linkage/validation.js';
import type { TransferItem } from '../transfer-items-store.js';
import { transferTargetFields } from '../transfer-items.js';

/** R2-T08 §8.3：员工和业务头已在组闭包内加锁，快照、计划和明细引用随执行结果一起提交。 */
export async function applySameDayEntry(
  tx: Tx,
  ctx: EmploymentContext,
  row: TransferItem,
  source: EmploymentRecord,
  departmentId: string,
) {
  const { id: businessId, employeeId, effectiveDate } = source;
  const trigger = `org-adjustment:${row.adjustmentId}`;
  // 全组已复核过员工基线，前一行的职责转交仍可能在本事务内推进本业务 revision。
  const record = await loadEmploymentRecord(tx, ctx.tenantId, businessId, effectiveDate);
  if (!record) throw new AppError('CONFLICT', '员工任职基线已变化', { reason: 'BASELINE_CHANGED' });
  const context = { ...ctx, expectedRevision: record.revision, commandId: `${trigger}:${row.id}` };
  const options = hasLinkage(row.linkage) ? row.linkage : null;
  if (options) {
    if (await latestLinkage(tx, ctx.tenantId, businessId))
      throw new AppError('CONFLICT', '同日入职业务已有补齐项计划', { reason: 'SAME_DAY_LINKAGE_CONFLICT' });
    await validateLinkage(tx, context, employeeId, options, effectiveDate, effectiveDate);
  }
  await editEmploymentRecord(
    tx,
    context,
    businessId,
    { fields: { ...transferTargetFields(row), departmentId } },
    'api',
    { orgAdjustmentEntry: { withEstablishment: row.withEstablishment } },
  );
  const version = options ? await appendLinkageVersion(tx, context, { businessId, employeeId }, options) : null;
  if (version) {
    if (effectiveDate <= tenantLocalDate(ctx.now, ctx.timezone)) {
      await applyTransferCrossLinkage(tx, context, { id: businessId, employeeId, effectiveDate });
    } else {
      await auditEmployment(tx, context, ORG_ADJUSTMENT_LINKAGE_PENDING, 'employment-business', businessId, null, {
        effectiveDate,
      });
    }
  }
  await tx
    .update(table)
    .set({ inPlaceBusinessId: businessId, linkageVersionId: version?.versionId ?? null })
    .where(and(eq(table.tenantId, ctx.tenantId), eq(table.adjustmentId, row.adjustmentId), eq(table.id, row.id)));
  await recordAudit(tx, {
    tenantId: ctx.tenantId,
    actorUserId: null,
    action: 'org-adjustment.item.in-place',
    objectType: 'org-adjustment-item',
    objectId: row.id,
    before: { departmentId: record.fields.departmentId },
    after: { trigger, itemId: row.id, adjustmentId: row.adjustmentId, departmentId },
    commandId: context.commandId,
    occurredAt: ctx.now,
    scope: { employeeId, orgId: departmentId },
  });
}
