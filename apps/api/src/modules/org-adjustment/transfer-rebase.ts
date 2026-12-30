/**
 * 调动明细的基线刷新（R2-T08 §2.5 / §6.3 路由 8、9，BE-11c-b 第 2 轮 P2-3）：员工现行任职或 revision 在建行后被外部改动，
 * 提交 409 `ORG_ADJUSTMENT_BASELINE_CHANGED` 后，申请人显式刷新（单行或整单）把基线改成当前值再提交。
 * 刷新是“带权的确认”：锁单后预读基线，按申请人当前权限逐行走与保存同一条授权链（新建口径），
 * 通过后写入预读版本；只确认版本，不豁免业务约束（范围仍由整单校验按生效日重判）。每行一条 `org-adjustment.rebase` 审计。
 */
import { sql, type Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { rowsOf } from '../org/read-model.js';
import { invalid } from '../org/validation.js';
import { ROW_NOT_FOUND } from './hidden-rows.js';
import { bumpRevision } from './items-store.js';
import { editable, type AdjustmentView, type WriteContext } from './service.js';
import {
  assertTransferPosition,
  type TransferGate,
  type TransferResult,
  type TransferWrite,
} from './transfer-items.js';
import { auditTransfer, loadTransfers, updateTransfer, type TransferItem } from './transfer-items-store.js';

/** DEC-1592：同一条查询取生效日任职与员工 revision，避免拼接两次提交。无任职时留空，判权后再报错。 */
async function readTransferBaselines(tx: Tx, tenantId: string, date: string, rows: readonly TransferItem[]) {
  if (!rows.length) return new Map<string, { recordId: string; revision: number }>();
  const ids = rows.map((row) => row.employeeId);
  const bases = rowsOf<{ employeeId: string; recordId: string; revision: number }>(
    await tx.execute(sql`SELECT e.id AS "employeeId", t.record_id AS "recordId", e.revision
      FROM employment_employees e
      JOIN employment_timeline t ON t.tenant_id=e.tenant_id AND t.employee_id=e.id
      WHERE e.tenant_id=${tenantId} AND e.id=ANY(${`{${ids.join(',')}}`}::uuid[])
        AND t.valid_during @> ${date}::date`),
  );
  return new Map(bases.map((base) => [base.employeeId, base]));
}

/** 把这些行的基线刷到当前值。只给手写行用：生成行的内容是按生成当时的任职算的，刷基线不会重算（DEC-1040）。 */
export async function rebaseTransferRows(
  tx: Tx,
  ctx: WriteContext,
  view: AdjustmentView,
  rows: readonly TransferItem[],
  gate: TransferGate,
  mode: 'single' | 'all',
): Promise<TransferItem[]> {
  const bases = await readTransferBaselines(tx, ctx.tenantId, view.effectiveDate, rows);
  await gate.rejudge(tx, view, rows);
  const scope = { adjustmentId: view.id, subjectOrgId: view.approvalSubjectOrgId };
  const refreshed: TransferItem[] = [];
  for (const row of rows) {
    if (mode === 'single') await assertTransferPosition(tx, row, view.effectiveDate);
    const base = bases.get(row.employeeId);
    if (!base) throw invalid('employeeId', '员工在生效日没有现行任职');
    const after: TransferItem = { ...row, baseRecordId: base.recordId, baseEmployeeRevision: base.revision };
    await updateTransfer(tx, after);
    await auditTransfer(tx, ctx, 'org-adjustment.rebase', scope, row, after);
    refreshed.push(after);
  }
  return refreshed;
}

/**
 * 整单刷新里调动分区的部分：与组织明细同一次 revision + 1（由调用方的整单刷新统一加）。
 * 换负责人生成行不刷：它们的目标值（部门、经理）是按生成当时的任职算的，基线过期后只能从来源组织行重新生成，
 * 否则会带着旧目标值拿到新基线、绕过提交时的基线关口（DEC-1040，R2-T08 §2.5）。
 */
export async function rebaseAllTransfers(tx: Tx, ctx: WriteContext, id: string, gate: TransferGate): Promise<void> {
  const view = await editable(tx, ctx, id);
  const rows = (await loadTransfers(tx, ctx.tenantId, id)).filter((row) => !row.generatedByItemId);
  await rebaseTransferRows(tx, ctx, view, rows, gate, 'all');
}

/** 路由 8（section = transfer）：单行刷新；隐藏行与不存在同一 404。 */
export async function rebaseTransferItem(
  tx: Tx,
  ctx: WriteContext,
  id: string,
  itemId: string,
  gate: TransferGate,
  hidden: ReadonlySet<string>,
): Promise<TransferWrite> {
  const view = await editable(tx, ctx, id);
  const row = (await loadTransfers(tx, ctx.tenantId, id)).find((item) => item.id === itemId);
  if (!row || hidden.has(row.id)) throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
  if (row.generatedByItemId) {
    throw new AppError('CONFLICT', '系统生成的调动明细随来源行，不能单独刷新', {
      reason: 'ORG_ADJUSTMENT_ITEM_GENERATED',
    });
  }
  const items = await rebaseTransferRows(tx, ctx, view, [row], gate, 'single');
  const result: TransferResult = { adjustmentId: id, revision: await bumpRevision(tx, ctx, id), items };
  return { status: 200, result };
}
