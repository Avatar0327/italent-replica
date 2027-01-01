/**
 * 联动子项（REQ-LNK-001 R3，`21` AC-LNK-04）：每个子项在自己的保存点里执行，业务拒绝只记该子项失败（原因、次数），
 * 存储 / 依赖错误原样抛出由调用方整体回滚。范围外记录不是子项失败：按 DEC-178 整单拒绝（不吞成失败记录）。
 */
import { and, eq, sql, transferLinkageItems, type Tx } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { AppError } from '../../../errors.js';
import { auditEmployment, assertRevision, requireLinkedEmploymentRecord } from '../../employment/context.js';
import { findCurrentRecord } from '../../employment/read-model.js';
import { lockTransferParticipants } from '../../employment/transfer-locks.js';
import type { EmploymentContext } from '../../employment/types.js';
import { authorizeInsuranceFields, authorizeOrgRole, authorizeSubordinateField, type LinkageAccess } from './access.js';
import { appendInsuranceArchive } from './insurance-archive.js';
import { dutyItemFailure, executeDutyItem, type DutyItemFailure } from './duty-execution.js';
import type { DutyRelation, OrgRole } from './input.js';
import { transferPartTimePort } from './part-time.js';
import { maskDutyFailure } from './reasons.js';

export type LinkageItemRow = typeof transferLinkageItems.$inferSelect;

export interface LinkageItemView {
  readonly id: string;
  readonly revision: number;
  readonly itemType: LinkageItemRow['itemType'];
  readonly subordinateId: string | null;
  readonly orgId: string | null;
  readonly orgRole: string | null;
  readonly relation: string | null;
  readonly receiverId: string | null;
  readonly partTimeRecordId: string | null;
  readonly effectiveDate: string;
  readonly status: LinkageItemRow['status'];
  readonly attemptCount: number;
  readonly lastAttemptAt: string | null;
  readonly failure: { readonly code: string; readonly message: string; readonly rule: string | null } | null;
}

/** 职责转交子项只给统一文案（DEC-1641）：读取已按 `dutyTransfer` 字段决定整块给不给；兼职、社保子项照原样给。 */
export function itemView(row: LinkageItemRow): LinkageItemView {
  const failure = row.failureCode
    ? { code: row.failureCode, message: row.failureMessage ?? '', rule: row.failureRule }
    : null;
  return {
    id: row.id,
    revision: row.revision,
    itemType: row.itemType,
    subordinateId: row.subordinateId,
    orgId: row.orgId,
    orgRole: row.orgRole,
    relation: row.relation,
    receiverId: row.receiverId,
    partTimeRecordId: row.partTimeRecordId,
    effectiveDate: row.effectiveDate,
    status: row.status,
    attemptCount: row.attemptCount,
    lastAttemptAt: row.lastAttemptAt ? new Date(row.lastAttemptAt).toISOString() : null,
    failure: row.itemType.startsWith('duty_') ? maskDutyFailure(failure, true) : failure,
  };
}

/** 执行一次并记结果；结果与审计、outbox 同事务（AGENTS.md §10）。 */
export async function attemptLinkageItem(tx: Tx, ctx: EmploymentContext, item: LinkageItemRow) {
  let failure: DutyItemFailure | null = null;
  try {
    await tx.transaction((savepoint) => executeItem(savepoint, ctx, item));
  } catch (error) {
    failure = dutyItemFailure(error);
    if (!failure) throw error;
  }
  const [saved] = await tx
    .update(transferLinkageItems)
    .set({
      status: failure ? 'failed' : 'succeeded',
      attemptCount: item.attemptCount + 1,
      failureCode: failure?.code ?? null,
      failureMessage: failure?.message ?? null,
      failureRule: failure?.rule ?? null,
      revision: item.revision + 1,
      lastAttemptAt: ctx.now,
    })
    .where(sql`tenant_id=${ctx.tenantId} AND id=${item.id}::uuid AND revision=${item.revision}`)
    .returning();
  if (!saved) throw new AppError('REVISION_CONFLICT', '联动子项已变更，请刷新后显式重提');
  // 失败事件即 HR 待办的通知来源（outbox 消费者推送给对该员工有权的 HR）。
  await auditEmployment(
    tx,
    ctx,
    `transfer.linkage.item.${saved.status}`,
    'transfer-linkage',
    item.businessId,
    { itemId: item.id, status: item.status, attemptCount: item.attemptCount },
    { itemId: item.id, itemType: item.itemType, status: saved.status, attemptCount: saved.attemptCount, failure },
  );
  return saved as LinkageItemRow;
}

async function executeItem(tx: Tx, ctx: EmploymentContext, item: LinkageItemRow) {
  if (item.itemType === 'insurance_archive') {
    await appendInsuranceArchive(tx, ctx, item);
    return;
  }
  if (item.itemType === 'part_time_end') {
    await transferPartTimePort().end(tx, ctx, {
      employeeId: item.employeeId,
      recordId: item.partTimeRecordId!,
      endDate: item.effectiveDate,
      itemId: item.id,
    });
    return;
  }
  const common = { employeeId: item.employeeId, receiverId: item.receiverId!, effectiveDate: item.effectiveDate };
  await executeDutyItem(
    tx,
    ctx,
    item.itemType === 'duty_org_role'
      ? { kind: 'org_role', ...common, orgId: item.orgId!, orgRole: item.orgRole as OrgRole }
      : { kind: 'subordinate', ...common, subordinateId: item.subordinateId!, relation: item.relation as DutyRelation },
    // 离职 / 调动内转交保持现行为（下属原地改写、不复核组织启用），菜单口径见 duty-execution.ts（DEC-385③）。
    { caller: 'linkage' },
  );
}

export async function loadLinkageItem(tx: Tx, tenantId: string, id: string, lock = false) {
  const query = tx
    .select()
    .from(transferLinkageItems)
    .where(and(eq(transferLinkageItems.tenantId, tenantId), eq(transferLinkageItems.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  if (!row) throw new AppError('NOT_FOUND', '联动子项不存在');
  return row;
}

/**
 * HR 单独重试失败子项：F-008 先锁调动人与被改写的下属（员工 UUID 序），再锁子项行；revision 不一致 409，
 * 由客户端刷新后显式重提。操作人范围外的下属在执行前即整单拒绝（DEC-178）。
 */
export async function retryLinkageItem(
  tx: Tx,
  ctx: EmploymentContext,
  id: string,
  access?: LinkageAccess,
): Promise<LinkageItemView> {
  const planned = await loadLinkageItem(tx, ctx.tenantId, id);
  await lockTransferParticipants(tx, ctx, planned.employeeId, planned.subordinateId ? [planned.subordinateId] : []);
  const item = await loadLinkageItem(tx, ctx.tenantId, id, true);
  assertRevision(ctx.expectedRevision, item.revision);
  if (item.status !== 'failed')
    throw new AppError('CONFLICT', '只有失败的联动子项可以重试', { reason: 'LINKAGE_ITEM_NOT_FAILED' });
  // PR #74 第二轮 P1-1 / P1-5：重试与首次执行同样按改写的真实字段与组织范围授权。
  if (item.itemType === 'duty_subordinate') await authorizeSubordinateField(ctx, item.relation as DutyRelation);
  if (item.itemType === 'duty_org_role') await authorizeOrgRole(tx, ctx, access, item.orgId!, item.orgRole as OrgRole);
  // 第 2 轮 P1：员工锁内再按当前权限复核社保三个调整字段（入口与命令守卫判过后权限可能被撤）。
  if (item.itemType === 'insurance_archive') await authorizeInsuranceFields(tx, ctx, item.businessId);
  if (item.itemType === 'duty_subordinate') {
    const today = tenantLocalDate(ctx.now, ctx.timezone);
    const record = await findCurrentRecord(tx, ctx.tenantId, item.subordinateId!, today);
    if (record)
      await requireLinkedEmploymentRecord(tx, ctx, item.subordinateId!, record.fields.departmentId, record.id);
  }
  return itemView(await attemptLinkageItem(tx, ctx, item));
}
