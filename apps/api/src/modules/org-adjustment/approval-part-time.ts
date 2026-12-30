/** R2-T08 §4.4、§6.3：审批中编辑兼职，新旧两侧先整批判可达，再逐行判写权。 */
import { isDeepStrictEqual } from 'node:util';
import type { Tx } from '@italent/db';
import { z } from 'zod';
import { addDays, ORG_ADJUSTMENT_OBJECT_CODE as OBJECT } from '@italent/domain';
import { AppError } from '../../errors.js';
import type { ApprovalContext } from '../approval/context.js';
import type { EmploymentContext } from '../employment/types.js';
import type { TransferAuthorityDeps } from './transfer-access.js';
import { partTimeNotFound } from '../employment/part-time/read.js';
import { requirePartTimeRecordScope } from '../employment/part-time/validation.js';
import { invalid } from '../org/validation.js';
import { authorizeItem } from './access.js';
import { assertPartTimesVisible, completeRefs, type PartTimeRefs } from './hidden-rows.js';
import type { ItemWorld } from './item-tree.js';
import type { JudgedBasis } from './judged-basis.js';
import { assertPartTimeInRange, authorizePartTime, authorizeSide, completePartTimeSide } from './part-time-access.js';
import {
  assertPartTimeTargets,
  mergePartTime,
  partTimePatch,
  partTimePatchOf,
  partTimeBaselineIssues,
  partTimeSources,
  sourceIds,
  type PartTimeItem,
  type PartTimePatch,
} from './part-time-items.js';
import { checkPartTimePositions, type PositionScopes } from './part-time-positions.js';
import { anchorOrg } from './position-items.js';
import { orgSectionDisclosed } from './disclosure.js';
import { getModuleViewableFieldsInTransaction } from '../permission/module-access.js';
import { WholeCheckError } from './envelope.js';

export const PART_TIME_PREFIX = 'partTimeItems.';
const itemRef = z.strictObject({ itemRef: z.string() });
type Patches = Map<string, PartTimePatch>;
export interface EditRefs {
  previewPositions: PositionScopes;
  beforeRefs: PartTimeRefs;
  afterRefs: PartTimeRefs;
  previewRefs: PartTimeRefs | null;
}

export interface PartTimeEdit extends EditRefs {
  section: 'partTime';
  positions: PositionScopes;
  before: PartTimeItem;
  after: PartTimeItem;
  basis: JudgedBasis;
  buttons: string[];
  sourceOrg: string | null;
  effectiveDate: string;
  approvalSubjectOrgId: string;
  priorSubject: string;
  priorEffectiveDate?: string;
  beforeParent: string | null;
  afterParent: string | null;
}

export function parsePartTimeEdits(fields: Record<string, unknown>) {
  const patches: Patches = new Map();
  for (const [code, entries] of Object.entries(fields)) {
    if (!code.startsWith(PART_TIME_PREFIX)) continue;
    const key = code.slice(PART_TIME_PREFIX.length);
    if (!['departmentId', 'positionId', 'endDate'].includes(key)) throw invalid(code, '该明细字段不能在审批中修改');
    if (!Array.isArray(entries) || !entries.length) throw invalid(code, '明细字段须按行给值');
    const seen = new Set<string>();
    for (const entry of entries as { itemId?: unknown; value?: unknown }[]) {
      if (typeof entry?.itemId !== 'string' || !('value' in entry)) throw invalid(code, '明细字段须按行给值');
      const id = entry.itemId.toLowerCase();
      const ref = key !== 'endDate' && itemRef.safeParse(entry.value).data;
      const column = ref ? key.replace('Id', 'ItemId') : key;
      const parsed = partTimePatch.safeParse({ [column]: ref ? ref.itemRef : entry.value });
      if (!parsed.success || seen.has(id)) throw invalid('partTimeItems', '兼职明细字段格式不正确');
      seen.add(id);
      patches.set(id, { ...patches.get(id), ...parsed.data });
    }
  }
  return patches;
}

function parentOf(tx: Tx, world: ItemWorld, row: PartTimeItem) {
  const orgItemId = row.departmentItemId;
  return orgItemId ? anchorOrg(tx, { ...row, orgItemId }, world.items) : null;
}

// 预检与最终判权之间正式职位可能换版；两次实际判过的组织均须保留。
function includePreview(current: PartTimeRefs, preview: PartTimeRefs) {
  for (const key of ['department', 'position'] as const) {
    const ref = current[key];
    if (!ref) continue;
    for (const org of preview[key]?.anchors ?? []) {
      if (!ref.anchors.includes(org)) ref.anchors.push(org);
    }
    ref.count = ref.anchors.length;
  }
  return current;
}

async function plan(tx: Tx, ctx: ApprovalContext, world: ItemWorld, patches: Patches, saved?: readonly PartTimeEdit[]) {
  const rows = new Map(saved ? [] : world.partTimes.map((row) => [row.id, row]));
  const records = new Map(saved?.map((record) => [record.before?.id, record]));
  if (saved && (saved.length !== patches.size || records.size !== patches.size)) throw partTimeNotFound();
  const changes = [...patches].map(([id, patch]) => {
    if (saved) {
      const prior = records.get(id);
      if (!prior?.basis || !Array.isArray(prior.buttons) || !prior.effectiveDate || !prior.approvalSubjectOrgId)
        throw partTimeNotFound();
      if (!prior.priorSubject || prior.priorSubject !== saved[0]!.priorSubject) throw partTimeNotFound();
      for (const row of [prior.before, prior.after]) {
        const parent = row === prior.before ? prior.beforeParent : prior.afterParent;
        if (row?.departmentItemId ? !parent : parent !== null) throw partTimeNotFound();
        if (row?.id !== id || row.tenantId !== world.tenantId || row.adjustmentId !== world.view.id)
          throw partTimeNotFound();
        if (!completePartTimeSide(row) || !row.employeeId || ![1, 2, 3].includes(row.operation))
          throw partTimeNotFound();
        if (row.operation !== 2 && !row.departmentId && !row.departmentItemId) throw partTimeNotFound();
        if (row.operation === 1 ? prior.sourceOrg !== null : !row.partTimeRecordId || !prior.sourceOrg)
          throw partTimeNotFound();
      }
      if (!completeRefs(prior.before, prior.beforeRefs) || !completeRefs(prior.after, prior.afterRefs))
        throw partTimeNotFound();
      if (prior.beforeParent && !prior.beforeRefs.department!.anchors.includes(prior.beforeParent))
        throw partTimeNotFound();
      if (prior.afterParent && !prior.afterRefs.department!.anchors.includes(prior.afterParent))
        throw partTimeNotFound();
      if (patch.departmentItemId || patch.positionItemId) {
        if (!prior.previewRefs || !completeRefs(prior.after, prior.previewRefs)) throw partTimeNotFound();
      } else if (prior.previewRefs !== null) throw partTimeNotFound();
      return { before: prior.before, after: prior.after, prior };
    }
    const before = rows.get(id);
    if (!before || before.generatedByItemId) throw partTimeNotFound();
    const after = mergePartTime(before, patch);
    // 空结束日回填后再判写权，确保回执中的两侧与首次判权一致。
    if (after.operation !== 1 && !after.endDate) after.endDate = addDays(world.view.effectiveDate, -1);
    return { before, after };
  });
  const deps = { authorize: ctx.exitEditAuthorize!, clock: () => ctx.now };
  const { effectiveDate, approvalSubjectOrgId } = saved?.[0] ?? world.view;
  if (saved) {
    if (saved.some((r) => r.effectiveDate !== effectiveDate || r.approvalSubjectOrgId !== approvalSubjectOrgId))
      throw partTimeNotFound();
    const priorDate = saved[0]!.priorEffectiveDate;
    if (!z.iso.date().optional().safeParse(priorDate).success || saved.some((r) => r.priorEffectiveDate !== priorDate))
      throw partTimeNotFound();
    await authorizeItem(tx, deps, ctx, { subjectOrgId: saved[0]!.priorSubject, orgIds: [] });
    if (saved.some((r) => r.beforeParent || r.afterParent)) {
      const fields = await getModuleViewableFieldsInTransaction(deps, ctx, OBJECT, tx);
      if (!orgSectionDisclosed({ fields })) throw partTimeNotFound();
    }
  }
  return { changes, deps, effectiveDate, approvalSubjectOrgId };
}

// 预检只解析这一侧兼职引用的职位，避免无关职位的无效锚点中断整批判权。
function forPreview(world: ItemWorld, rows: PartTimeItem[], preview: boolean) {
  if (!preview) return world;
  const ids = new Set(rows.map((row) => row.positionItemId));
  return { ...world, positions: world.positions.filter((row) => ids.has(row.id)) };
}

type Stage = { preview: boolean; captured: Map<string, EditRefs> } | { saved: readonly PartTimeEdit[] };

/** DEC-1510③ 同批改期按改前、改后顺序留存。即使职位相同，两天的部门也可能不同。 */
async function checkEditPositions(
  tx: Tx,
  deps: TransferAuthorityDeps,
  emp: EmploymentContext,
  beforeDate: string,
  effectiveDate: string,
  change: Pick<PartTimeEdit, 'before' | 'after'>,
  anchors?: PositionScopes,
): Promise<PositionScopes> {
  const { before, after } = change;
  if (!before.positionId || beforeDate === effectiveDate)
    return checkPartTimePositions(tx, deps, emp, effectiveDate, change, anchors);

  if (anchors !== undefined && !Array.isArray(anchors)) throw partTimeNotFound();
  const oldSide = { before, after: null };
  const original = await checkPartTimePositions(tx, deps, emp, beforeDate, oldSide, anchors?.slice(0, 1));
  // 改后仍是原职位时只复核范围。换成新职位时才校验有效性，不再按改后日期查旧职位。
  const candidate = { before: after.positionId === before.positionId ? before : null, after };
  const current = await checkPartTimePositions(tx, deps, emp, effectiveDate, candidate, anchors?.slice(1));
  return [...original, ...current];
}

async function visibleEdits(
  tx: Tx,
  ctx: ApprovalContext,
  beforeWorld: ItemWorld,
  world: ItemWorld,
  patches: Patches,
  stage: Stage,
) {
  const saved = 'saved' in stage ? stage.saved : undefined;
  const preview = 'preview' in stage && stage.preview;
  const { changes, deps, effectiveDate, approvalSubjectOrgId } = await plan(tx, ctx, world, patches, saved);
  const view = { id: world.view.id, effectiveDate, approvalSubjectOrgId };
  const rows = changes.map((c) => c.before);
  const targets = changes.map((c) => c.after);
  const oldView = saved ? view : beforeWorld.view;
  const { scope, refs: beforeRefs } = await assertPartTimesVisible(
    tx,
    deps,
    ctx,
    oldView,
    rows,
    'required',
    forPreview(beforeWorld, rows, preview),
    saved?.map((r) => r.beforeRefs),
  );
  // DEC-1152：新引用在改挂前也须可达，生效日仍取新侧。
  let original: Map<string, PartTimeRefs> | undefined;
  if (preview || saved) {
    const refs = targets.filter(({ id }) => patches.get(id)?.departmentItemId || patches.get(id)?.positionItemId);
    const bases = saved?.flatMap((r) => r.previewRefs ?? []);
    const checked = await assertPartTimesVisible(
      tx,
      deps,
      ctx,
      view,
      refs,
      'required',
      forPreview(beforeWorld, refs, preview),
      bases,
    );
    original = checked.refs;
  }
  const { refs: afterRefs } = await assertPartTimesVisible(
    tx,
    deps,
    ctx,
    view,
    targets,
    'required',
    forPreview(world, targets, preview),
    saved?.map((r) => r.afterRefs),
  );
  if (!saved && targets.some((row) => row.departmentId && !world.orgs.has(row.departmentId))) throw partTimeNotFound();
  if (!scope) throw partTimeNotFound();
  const positions = new Map<string, PositionScopes>();
  const emp = { ...ctx, scope };
  const beforeDate = saved ? (saved[0]!.priorEffectiveDate ?? effectiveDate) : beforeWorld.view.effectiveDate;
  for (const change of changes) {
    const { before, prior } = change;
    const checkPositions = (anchors?: PositionScopes) =>
      checkEditPositions(tx, deps, emp, beforeDate, effectiveDate, change, anchors);
    // 预检和正式判权之间职位可能换部门。重放要用现权复核两次实际依据。
    if (prior) await checkPositions(prior.previewPositions ?? []);
    positions.set(before.id, await checkPositions(prior ? (prior.positions ?? []) : undefined));
  }
  if (preview) {
    for (const { id } of rows) {
      stage.captured.set(id, {
        previewPositions: positions.get(id)!,
        beforeRefs: beforeRefs.get(id)!,
        afterRefs: afterRefs.get(id)!,
        previewRefs: original?.get(id) ?? null,
      });
    }
  }
  return { deps, changes, rows, view, scope, beforeRefs, afterRefs, positions };
}

export async function judgePartTimeEdits(
  tx: Tx,
  ctx: ApprovalContext,
  beforeWorld: ItemWorld,
  world: ItemWorld,
  patches: Patches,
  stage: Stage,
): Promise<PartTimeEdit[]> {
  const edits: PartTimeEdit[] = [];
  if (!patches.size) return edits;
  try {
    const visible = await visibleEdits(tx, ctx, beforeWorld, world, patches, stage);
    const { deps, changes, rows, view, scope, beforeRefs, afterRefs } = visible;
    const { effectiveDate, approvalSubjectOrgId } = view;
    const emp = { ...ctx, scope };
    const sources = await partTimeSources(tx, ctx.tenantId, sourceIds(rows), effectiveDate);
    for (const { before, after, prior } of changes) {
      const source = before.partTimeRecordId ? sources.get(before.partTimeRecordId) : undefined;
      const orgIds = [source?.departmentId, prior?.sourceOrg, before.departmentId, after.departmentId];
      await authorizeItem(tx, deps, ctx, { subjectOrgId: approvalSubjectOrgId, orgIds });
      await authorizeSide(tx, emp, effectiveDate, before, false, source);
      await authorizeSide(tx, emp, effectiveDate, after, false, source);
      if (source && prior?.sourceOrg && prior.sourceOrg !== source.departmentId)
        await requirePartTimeRecordScope(tx, emp, source, prior.sourceOrg);
    }
    if ('preview' in stage && stage.preview) return edits;
    for (const { before, after, prior } of changes) {
      const options = { approval: true, submission: true, priorDepartment: prior?.sourceOrg };
      const { basis, buttons, source } = await authorizePartTime(tx, deps, ctx, view, { before, after }, options);
      const sourceOrg = source?.departmentId ?? null;
      if (before.operation !== 1 && !sourceOrg) throw partTimeNotFound();
      await authorizeItem(tx, deps, ctx, { subjectOrgId: approvalSubjectOrgId, orgIds: [sourceOrg] });
      if (prior) {
        if (!isDeepStrictEqual(basis, prior.basis) || !isDeepStrictEqual(buttons, prior.buttons))
          throw partTimeNotFound();
        continue;
      }
      const checked = 'captured' in stage && stage.captured.get(before.id);
      if (!checked) throw partTimeNotFound();
      assertPartTimeTargets(world, after);
      if (source) sources.set(source.id, source);
      edits.push({
        section: 'partTime',
        previewPositions: checked.previewPositions,
        positions: visible.positions.get(before.id)!,
        beforeRefs: includePreview(beforeRefs.get(before.id)!, checked.beforeRefs),
        afterRefs: includePreview(afterRefs.get(before.id)!, checked.afterRefs),
        previewRefs: checked.previewRefs,
        before,
        after,
        basis,
        buttons,
        sourceOrg,
        effectiveDate,
        approvalSubjectOrgId,
        priorSubject: beforeWorld.view.approvalSubjectOrgId,
        ...(beforeWorld.view.effectiveDate !== effectiveDate && { priorEffectiveDate: beforeWorld.view.effectiveDate }),
        beforeParent: await parentOf(tx, beforeWorld, before),
        afterParent: await parentOf(tx, world, after),
      });
    }
    if ('saved' in stage) return edits;
    const stale = await partTimeBaselineIssues(tx, ctx.tenantId, effectiveDate, rows, sources);
    if (stale.length) throw new WholeCheckError(stale);
    for (const edit of edits) {
      const { before, sourceOrg } = edit;
      const base = sources.get(before.partTimeRecordId!)?.base ?? null;
      edit.after = partTimePatchOf(before, patches.get(before.id)!, effectiveDate, base);
      assertPartTimeInRange(world, edit.after, sourceOrg);
    }
    return edits;
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') throw partTimeNotFound();
    throw error;
  }
}
