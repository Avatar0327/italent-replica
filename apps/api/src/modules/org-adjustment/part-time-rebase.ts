/** R2-T08 §2.5 / §6.3，提交和刷新共用首次依据。兼职锚点按组织与任职范围判，不走职位的重放分支。 */
import { isDeepStrictEqual } from 'node:util';
import type { Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import type { TenantContext } from '../../tenant-context.js';
import type { EmploymentContext } from '../employment/types.js';
import { requirePartTimeRecordScope } from '../employment/part-time/validation.js';
import { partTimeNotFound } from '../employment/part-time/read.js';
import { authorizeItem } from './access.js';
import { assertPartTimesVisible, ROW_NOT_FOUND } from './hidden-rows.js';
import { authorizePartTime, authorizeSide, completePartTimeSide } from './part-time-access.js';
import { loadPartTimes, partTimeSources, persistPartTime, sourceIds, type PartTimeItem } from './part-time-items.js';
import type { AdjustmentView, WriteContext } from './service.js';
import type { TransferAuthorityDeps } from './transfer-access.js';

export type Head = Pick<AdjustmentView, 'id' | 'effectiveDate' | 'approvalSubjectOrgId'>;
type Replay = { id: string; saved?: PartTimeReceipt };
interface Entry extends Pick<Awaited<ReturnType<typeof authorizePartTime>>, 'basis' | 'buttons'> {
  row: PartTimeItem;
  sourceOrg: string | null;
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
  request: Head | Replay,
  { itemId, submission }: { itemId?: string; submission?: boolean } = {},
): Promise<PartTimeReceipt> {
  const view = 'effectiveDate' in request ? request : receipt(ctx, request, itemId);
  const saved = 'effectiveDate' in request ? undefined : request.saved;
  const { id, effectiveDate, approvalSubjectOrgId } = view;
  const rows = saved ? saved.entries.map((e) => e.row) : await loadPartTimes(tx, ctx.tenantId, id);
  const selected = itemId ? rows.filter((row) => row.id === itemId) : rows;
  if (itemId && selected.length !== 1) throw missing();
  const scope = await assertPartTimesVisible(tx, deps, ctx, view, selected);
  const entries: Entry[] = [];
  try {
    // DEC-1487：整单先判完各行任职范围，不执行 authorizeSide 返回的字段和按钮检查。
    let preflight;
    if (!itemId && scope) {
      const sources = await partTimeSources(tx, ctx.tenantId, sourceIds(selected), effectiveDate);
      const check = async (emp: EmploymentContext, checkOrgs = false) => {
        for (const [index, row] of selected.entries()) {
          const source = row.partTimeRecordId ? sources.get(row.partTimeRecordId) : undefined;
          if (row.operation !== 1 && !source?.departmentId) throw missing();
          await authorizeSide(tx, emp, effectiveDate, row, !submission, source);
          const prior = saved?.entries[index]?.sourceOrg;
          const orgIds = [source?.departmentId, prior];
          if (checkOrgs) await authorizeItem(tx, deps, ctx, { subjectOrgId: approvalSubjectOrgId, orgIds });
          if (source && prior && prior !== source.departmentId)
            await requirePartTimeRecordScope(tx, emp, source, prior);
        }
      };
      await check({ ...ctx, scope, now: deps.clock(), expectedRevision: 0, commandId: '' }, true);
      preflight = { scope, check };
    }
    for (const [index, row] of selected.entries()) {
      const prior = saved?.entries[index];
      const change = { before: null, after: row };
      const options = { priorDepartment: prior?.sourceOrg, submission };
      const { basis, source, buttons } = await authorizePartTime(tx, deps, ctx, view, change, options, preflight);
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

function receipt(ctx: TenantContext, { id, saved }: Replay, itemId?: string) {
  if (!saved || saved.id !== id || !saved.effectiveDate || !saved.approvalSubjectOrgId) throw missing();
  if (!Array.isArray(saved.entries) || saved.entries.length !== saved.count) throw missing();
  if (itemId && saved.count !== 1) throw missing();
  for (const entry of saved.entries) {
    const row = entry?.row;
    if (!row?.id || row.tenantId !== ctx.tenantId || row.adjustmentId !== id) throw missing();
    if (!entry.basis || !entry.buttons || entry.revision === undefined) throw missing();
    if (!completePartTimeSide(row) || !row.employeeId || ![1, 2, 3].includes(row.operation)) throw missing();
    if (row.operation !== 2 && !row.departmentId && !row.departmentItemId) throw missing();
    if (row.operation !== 1 && (!row.partTimeRecordId || !entry.sourceOrg)) throw missing();
  }
  return saved;
}

export async function rebasePartTimes(tx: Tx, ctx: WriteContext, view: AdjustmentView, rows: Entry[], single = false) {
  const entries = single ? rows : rows.filter(({ row }) => row.operation !== 1);
  for (const { row, revision } of entries) {
    const after = { ...row, baseRecordRevision: revision };
    await persistPartTime(tx, ctx, view, { before: row, after }, true);
  }
}
