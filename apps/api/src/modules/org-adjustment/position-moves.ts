/**
 * 共享职位被搬走的引用检查（DEC-1082②，BE-11d2 P2-3）：本单里任何调动 / 停用转移生成行还引用着某职位时，
 * 同单的职位明细不能把它的所属组织改到别处（先改后停、经新增组织搬、审批人改明细，都走这一个入口）。
 */
import type { Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { positionBase, type PositionRow } from './position-items.js';
import type { AdjustmentView } from './service.js';

/** 这条职位明细是否把职位搬到别的组织（直接改所属组织，或经本单新增组织）。 */
export const movesOrg = (row: Pick<PositionRow, 'adjustType' | 'orgId' | 'orgItemId'>, baseOrgId: string | null) =>
  row.adjustType === 2 && (!!row.orgItemId || (!!row.orgId && row.orgId !== baseOrgId));

export const stillReferenced = () =>
  new AppError('CONFLICT', '本单仍有人员引用该职位，不能单独调整其所属组织', {
    reason: 'ORG_ADJUSTMENT_POSITION_STILL_REFERENCED',
  });

/** `referenced`：本单调动行引用的职位 ID；`rows`：要检查的职位明细（已含本次改动）。 */
export async function assertNoMovedReference(
  tx: Tx,
  tenantId: string,
  view: Pick<AdjustmentView, 'effectiveDate'>,
  referenced: ReadonlySet<string>,
  rows: readonly PositionRow[],
) {
  for (const row of rows) {
    if (row.adjustType !== 2 || !row.targetPositionId || !referenced.has(row.targetPositionId)) continue;
    const base = await positionBase(tx, { ...row, tenantId }, view.effectiveDate);
    if (base && movesOrg(row, (base.orgId as string | undefined) ?? null)) throw stillReferenced();
  }
}
