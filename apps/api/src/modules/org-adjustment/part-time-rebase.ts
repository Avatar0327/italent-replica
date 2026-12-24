/** R2-T08 §2.5 / §6.3，提交和刷新共用首次依据。兼职锚点按组织与任职范围判，不走职位的重放分支。 */
import { isDeepStrictEqual } from 'node:util';
import type { Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import type { TenantContext } from '../../tenant-context.js';
import { partTimeNotFound } from '../employment/part-time/read.js';
import { authorizeItem } from './access.js';
import { assertPartTimesVisible, ROW_NOT_FOUND } from './hidden-rows.js';
import type { JudgedBasis } from './judged-basis.js';
import { authorizePartTime, completePartTimeSide } from './part-time-access.js';
import { loadPartTimes, persistPartTime, type PartTimeItem } from './part-time-items.js';
import type { AdjustmentView, WriteContext } from './service.js';
import type { TransferAuthorityDeps } from './transfer-access.js';

type Head = Pick<AdjustmentView, 'id' | 'effectiveDate' | 'approvalSubjectOrgId'>;
interface Entry {
  row: PartTimeItem;
  sourceOrg: string | null;
  basis: JudgedBasis;
  buttons: string[];
  revision: number | null;
}
export interface PartTimeReceipt extends Head {
  count: number;
  entries: Entry[];
}

const missing = () => new AppError('NOT_FOUND', ROW_NOT_FOUND);

export async function authorizePartTimeRows(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: Head,
  itemId?: string,
  saved?: PartTimeReceipt,
): Promise<PartTimeReceipt> {
  const { id, effectiveDate, approvalSubjectOrgId } = view;
  const rows = saved ? saved.entries.map((e) => e.row) : await loadPartTimes(tx, ctx.tenantId, id);
  const selected = itemId ? rows.filter((row) => row.id === itemId) : rows;
  if (itemId && selected.length !== 1) throw missing();
  await assertPartTimesVisible(tx, deps, ctx, view, selected);
  const entries: Entry[] = [];
  try {
    for (const [index, row] of selected.entries()) {
      const prior = saved?.entries[index];
      const change = { before: null, after: row };
      const { basis, source, buttons } = await authorizePartTime(tx, deps, ctx, view, change, prior?.sourceOrg);
      const sourceOrg = source?.departmentId ?? null;
      if (row.operation !== 1 && !sourceOrg) throw partTimeNotFound();
      // 原兼职可并发换部门，按授权读取的版本再判组织范围，重放兼判首次部门。
      await authorizeItem(tx, deps, ctx, { subjectOrgId: approvalSubjectOrgId, orgIds: [sourceOrg, prior?.sourceOrg] });
      // 现权已逐次判过写字段和按钮；只有与首判清单完全一致才可回放。
      if (prior && (!isDeepStrictEqual(basis, prior.basis) || !isDeepStrictEqual(buttons, prior.buttons)))
        throw partTimeNotFound();
      entries.push({ row, sourceOrg, basis, buttons, revision: source?.base?.revision ?? null });
    }
  } catch (error) {
    if (!itemId && error instanceof AppError && error.code === 'NOT_FOUND') throw missing();
    throw error;
  }
  return { id, effectiveDate, approvalSubjectOrgId, count: entries.length, entries };
}

export async function rejudgePartTimes(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  id: string,
  saved?: PartTimeReceipt,
  itemId?: string,
) {
  if (
    !saved ||
    saved.id !== id ||
    !saved.effectiveDate ||
    !saved.approvalSubjectOrgId ||
    !Array.isArray(saved.entries) ||
    saved.count !== saved.entries.length ||
    (itemId && saved.count !== 1) ||
    saved.entries.some(
      (e) =>
        !e?.row?.id ||
        !completePartTimeSide(e.row) ||
        !e.row.employeeId ||
        ![1, 2, 3].includes(e.row.operation) ||
        (e.row.operation !== 2 && !e.row.departmentId && !e.row.departmentItemId) ||
        !e.basis ||
        !e.buttons ||
        e.revision === undefined ||
        e.row.adjustmentId !== id ||
        e.row.tenantId !== ctx.tenantId ||
        (e.row.operation !== 1 && (!e.row.partTimeRecordId || !e.sourceOrg)),
    )
  )
    throw missing();
  await authorizePartTimeRows(tx, deps, ctx, saved, itemId, saved);
}

export async function rebasePartTimes(
  tx: Tx,
  ctx: WriteContext,
  view: AdjustmentView,
  receipt: PartTimeReceipt,
  single = false,
) {
  for (const { row, revision } of receipt.entries) {
    if (!single && row.operation === 1) continue;
    const after = { ...row, baseRecordRevision: revision };
    await persistPartTime(tx, ctx, view, { before: row, after }, true);
  }
}
