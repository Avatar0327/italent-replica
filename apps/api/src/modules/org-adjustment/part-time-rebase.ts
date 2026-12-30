/** R2-T08 §2.5 / §6.3，提交和刷新共用首次依据。兼职锚点按组织与任职范围判，不走职位的重放分支。 */
import { isDeepStrictEqual } from 'node:util';
import type { Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import type { TenantContext } from '../../tenant-context.js';
import { requirePartTimeRecordScope } from '../employment/part-time/validation.js';
import { partTimeNotFound } from '../employment/part-time/read.js';
import { ADJUSTMENT_NOT_FOUND, authorizeItem } from './access.js';
import { assertPartTimesVisible, completeRefs, ROW_NOT_FOUND, type PartTimeRefs } from './hidden-rows.js';
import type { JudgedBasis } from './judged-basis.js';
import { authorizePartTime, authorizeSide, completePartTimeSide, judgeGeneratedParts } from './part-time-access.js';
import {
  generatedPartTime,
  loadPartTimes,
  partTimeOriginals,
  partTimeSources,
  persistPartTime,
  sourceIds,
  type PartTimeItem,
} from './part-time-items.js';
import { checkPartTimePositions } from './part-time-positions.js';
import { positionDepartmentError } from './position-department.js';
import { loadPositions } from './position-items.js';
import type { AdjustmentView, WriteContext } from './service.js';
import type { TransferAuthorityDeps } from './transfer-access.js';

type Head = Pick<AdjustmentView, 'id' | 'effectiveDate' | 'approvalSubjectOrgId'>;
type Replay = { id: string; saved?: PartTimeReceipt };
interface Entry {
  row: PartTimeItem;
  refs: PartTimeRefs;
  sourceOrg: string | null;
  basis: JudgedBasis;
  buttons: string[];
  revision: number | null;
  originals: ReturnType<typeof partTimeOriginals>;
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
  const savedRefs = saved?.entries.map((entry) => entry.refs);
  const { scope, refs } = await assertPartTimesVisible(
    tx,
    deps,
    ctx,
    view,
    selected,
    'scopeOnly',
    undefined,
    savedRefs,
  );
  const entries: Entry[] = [];
  if (itemId && selected[0]?.generatedByItemId) throw generatedPartTime();
  try {
    // DEC-1487：整单先判完各行任职范围，不执行 authorizeSide 返回的字段和按钮检查。
    if (!itemId && scope) {
      const emp = { ...ctx, scope, now: deps.clock(), expectedRevision: 0, commandId: '' };
      const sources = await partTimeSources(tx, ctx.tenantId, sourceIds(selected), effectiveDate);
      for (const [index, row] of selected.entries()) {
        const source = row.partTimeRecordId ? sources.get(row.partTimeRecordId) : undefined;
        if (row.operation !== 1 && !source?.departmentId) throw missing();
        await authorizeSide(tx, emp, effectiveDate, row, !submission, source);
        const prior = saved?.entries[index]?.sourceOrg;
        const orgIds = [source?.departmentId, prior];
        await authorizeItem(tx, deps, ctx, { subjectOrgId: approvalSubjectOrgId, orgIds });
        if (source && prior && prior !== source.departmentId) await requirePartTimeRecordScope(tx, emp, source, prior);
      }
    }
    for (const [index, row] of selected.entries()) {
      const prior = saved?.entries[index];
      // DEC-1510③、1152：首次单行刷新先判原职位范围，再判行写权。重放不查后来的职位版本。
      if (itemId && !saved && row.positionId) {
        const emp = { ...ctx, scope, now: deps.clock(), expectedRevision: 0, commandId: '' };
        await checkPartTimePositions(tx, deps, emp, effectiveDate, { before: row, after: row });
      }
      const change = { before: null, after: row };
      const options = { priorDepartment: prior?.sourceOrg, submission };
      const { basis, source, buttons } = row.generatedByItemId
        ? (await judgeGeneratedParts(tx, deps, ctx, view, [{ ...row, sourceOrg: prior?.sourceOrg ?? undefined }]))[0]!
        : await authorizePartTime(tx, deps, ctx, view, change, options);
      const sourceOrg = source?.departmentId ?? null;
      if (row.operation !== 1 && !sourceOrg) throw partTimeNotFound();
      // 原兼职可并发换部门，按授权读取的版本再判组织范围，重放兼判首次部门。
      await authorizeItem(tx, deps, ctx, { subjectOrgId: approvalSubjectOrgId, orgIds: [sourceOrg, prior?.sourceOrg] });
      // 现权已逐次判过写字段和按钮；只有与首判清单完全一致才可回放。
      if (prior && (!isDeepStrictEqual(basis, prior.basis) || !isDeepStrictEqual(buttons, prior.buttons)))
        throw partTimeNotFound();
      entries.push({
        row,
        refs: refs.get(row.id)!,
        sourceOrg,
        basis,
        buttons,
        revision: source?.base?.revision ?? null,
        originals: partTimeOriginals(source),
      });
    }
  } catch (error) {
    if (!itemId && error instanceof AppError && error.code === 'NOT_FOUND') throw missing();
    throw error;
  }
  return { id, effectiveDate, approvalSubjectOrgId, count: entries.length, entries };
}

function receipt(ctx: TenantContext, { id, saved }: Replay, itemId?: string) {
  // 仅整单的残缺依据按申请不存在处理。单行刷新保持原错误。
  const missing = () => new AppError('NOT_FOUND', itemId ? ROW_NOT_FOUND : ADJUSTMENT_NOT_FOUND);
  if (!saved || saved.id !== id || !saved.effectiveDate || !saved.approvalSubjectOrgId) throw missing();
  if (!Array.isArray(saved.entries) || saved.entries.length !== saved.count) throw missing();
  if (itemId && saved.count !== 1) throw missing();
  const seen = new Set<string>();
  for (const entry of saved.entries) {
    const row = entry?.row;
    if (!row?.id || row.tenantId !== ctx.tenantId || row.adjustmentId !== id) throw missing();
    if (!entry.basis || !entry.buttons || entry.revision === undefined) throw missing();
    if (!completePartTimeSide(row) || !row.employeeId || ![1, 2, 3].includes(row.operation)) throw missing();
    if (seen.has(row.id) || !completeRefs(row, entry.refs)) throw missing();
    seen.add(row.id);
    if (row.operation !== 2 && !row.departmentId && !row.departmentItemId) throw missing();
    if (row.operation !== 1 && (!row.partTimeRecordId || !entry.sourceOrg)) throw missing();
  }
  return saved;
}

export async function rebasePartTimes(tx: Tx, ctx: WriteContext, view: AdjustmentView, rows: Entry[], single = false) {
  const entries = single ? rows : rows.filter(({ row }) => row.operation !== 1 && !row.generatedByItemId);
  for (const { row, revision, originals } of entries) {
    if (single) {
      const positions = row.positionItemId ? await loadPositions(tx, ctx.tenantId, view.id) : [];
      const error = await positionDepartmentError(tx, view.effectiveDate, 'partTime', row, positions);
      if (error) throw error;
    }
    const after = { ...row, baseRecordRevision: revision, ...originals };
    await persistPartTime(tx, ctx, view, { before: row, after }, true);
  }
}
