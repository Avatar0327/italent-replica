/** R2-T08 §4.4、§6.3：审批中编辑兼职，新旧两侧先整批判可达，再逐行判写权。 */
import { isDeepStrictEqual } from 'node:util';
import { and, eq, inArray, jobPositionObjects, type Tx } from '@italent/db';
import { z } from 'zod';
import { addDays, ORG_ADJUSTMENT_OBJECT_CODE as OBJECT } from '@italent/domain';
import { AppError } from '../../errors.js';
import type { ApprovalContext } from '../approval/context.js';
import { partTimeNotFound } from '../employment/part-time/read.js';
import { requirePartTimeRecordScope } from '../employment/part-time/validation.js';
import { invalid } from '../org/validation.js';
import { authorizeItem } from './access.js';
import { assertPartTimesVisible } from './hidden-rows.js';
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
import { anchorOrg } from './position-items.js';
import { orgSectionDisclosed } from './disclosure.js';
import { getModuleViewableFieldsInTransaction } from '../permission/module-access.js';
import { WholeCheckError } from './envelope.js';

export const PART_TIME_PREFIX = 'partTimeItems.';
const itemRef = z.strictObject({ itemRef: z.string() });
type Patches = Map<string, PartTimePatch>;
export interface PartTimeEdit {
  section: 'partTime';
  before: PartTimeItem;
  after: PartTimeItem;
  basis: JudgedBasis;
  buttons: string[];
  sourceOrg: string | null;
  effectiveDate: string;
  approvalSubjectOrgId: string;
  priorSubject: string;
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

// 回执按首次实际部门复核，不能再沿当前明细解析上级。
function visibleSide(row: PartTimeItem, parent?: string | null) {
  if (!parent) return row;
  return { ...row, departmentItemId: null, departmentId: parent };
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
    await authorizeItem(tx, deps, ctx, { subjectOrgId: saved[0]!.priorSubject, orgIds: [] });
    if (saved.some((r) => r.beforeParent || r.afterParent)) {
      const fields = await getModuleViewableFieldsInTransaction(deps, ctx, OBJECT, tx);
      if (!orgSectionDisclosed({ fields })) throw partTimeNotFound();
    }
  }
  return { changes, deps, effectiveDate, approvalSubjectOrgId };
}

/** 直接引用也在写入前整批判存在，不能由外键报错或区分陌生部门与不可见部门。 */
async function assertTargets(tx: Tx, world: ItemWorld, targets: PartTimeItem[]) {
  if (targets.some((row) => row.departmentId && !world.orgs.has(row.departmentId))) throw partTimeNotFound();
  const ids = new Set(targets.flatMap((row) => row.positionId ?? []));
  if (!ids.size) return;
  const positions = await tx
    .select({ id: jobPositionObjects.id })
    .from(jobPositionObjects)
    .where(and(eq(jobPositionObjects.tenantId, world.tenantId), inArray(jobPositionObjects.id, [...ids])));
  if (positions.length !== ids.size) throw partTimeNotFound();
}

// 预检只解析这一侧兼职引用的职位，避免无关职位的无效锚点中断整批判权。
function forPreview(world: ItemWorld, rows: PartTimeItem[], preview: boolean) {
  if (!preview) return world;
  const ids = new Set(rows.map((row) => row.positionItemId));
  return { ...world, positions: world.positions.filter((row) => ids.has(row.id)) };
}

export async function judgePartTimeEdits(
  tx: Tx,
  ctx: ApprovalContext,
  beforeWorld: ItemWorld,
  world: ItemWorld,
  patches: Patches,
  preview: boolean,
  saved?: readonly PartTimeEdit[],
) {
  const edits: PartTimeEdit[] = [];
  if (!patches.size) return edits;
  try {
    const { changes, deps, effectiveDate, approvalSubjectOrgId } = await plan(tx, ctx, world, patches, saved);
    const view = { id: world.view.id, effectiveDate, approvalSubjectOrgId };
    const rows = changes.map((c) => visibleSide(c.before, c.prior?.beforeParent));
    const oldView = saved ? view : beforeWorld.view;
    const scope = await assertPartTimesVisible(tx, deps, ctx, oldView, rows, forPreview(beforeWorld, rows, preview));
    const targets = changes.map((c) => visibleSide(c.after, c.prior?.afterParent));
    // DEC-1152：新引用在改挂前也须可达，生效日仍取新侧。
    if (preview) {
      const refs = targets.filter(({ id }) => patches.get(id)?.departmentItemId || patches.get(id)?.positionItemId);
      await assertPartTimesVisible(tx, deps, ctx, view, refs, forPreview(beforeWorld, refs, preview));
    }
    await assertPartTimesVisible(tx, deps, ctx, view, targets, forPreview(world, targets, preview));
    if (!saved) await assertTargets(tx, world, targets);
    if (!scope) throw partTimeNotFound();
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
    if (preview) return edits;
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
      assertPartTimeTargets(world, after);
      if (source) sources.set(source.id, source);
      edits.push({
        section: 'partTime',
        before,
        after,
        basis,
        buttons,
        sourceOrg,
        effectiveDate,
        approvalSubjectOrgId,
        priorSubject: beforeWorld.view.approvalSubjectOrgId,
        beforeParent: await parentOf(tx, beforeWorld, before),
        afterParent: await parentOf(tx, world, after),
      });
    }
    if (saved) return edits;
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
