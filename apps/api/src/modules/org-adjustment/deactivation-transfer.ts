/**
 * 非空部门停用转移生成（R2-T08 §8.4，DEC-1082，BE-11d2）。
 * 停用行选了“转移到”目标部门时，在写组织明细的同一事务里为整支在职人员生成调动行、为整支启用中的职位生成停用行：
 *  - 调动行：部门取目标部门，类型取预置“跨部门调动”、表单取该类型默认表单，职务 / 职级 / 直线经理保持现值；
 *  - 职位引用（DEC-1082①，02_已确认决策 L1172）：目标部门恰有 1 个同名同职务的启用职位 → 匹配；目标部门没有任何同名
 *    职位 → 复制：生成职位明细（新增 / 复制类型）走 11d1 职位明细链，人员调动引用这条明细；只有同名异职务、或有多个
 *    同名同职务 → 整单 409，响应体不带任何候选明细。复制行同样计入 500 条上限、与同一职位的手写明细互斥；
 *  - 整支含兼职记录仍 409（ORG_ADJUSTMENT_TRANSFER_NOT_AVAILABLE），留给 11e2；编制自 11e 起随停用结束，不再拦截。
 * 候选人员先逐个过授权链（范围外 404），再判上限、重复与职位匹配，次序同 head-change.ts，错误才不会泄露范围外信息。
 * 分批改目标（批量转移开）时，该人的职位引用只按他新部门重算（DEC-1082②）。
 */
import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import { addDays } from '@italent/domain';
import { AppError } from '../../errors.js';
import { activeEmployees } from '../employment/org-people.js';
import { hasPositionIncumbents } from '../employment/personnel-reader.js';
import { findCurrentRecord } from '../employment/read-model.js';
import { rowsOf } from '../employment/record-store.js';
import type { PresetFields } from '../employment/types.js';
import { loadJobObject } from '../job/read-model.js';
import { orgSubtreeAt } from '../org/employment-linkage.js';
import { invalid } from '../org/validation.js';
import { readTransferCatalog } from '../transfer/configuration.js';
import { BASELINE_CHANGED, type ItemIssue } from './item-check.js';
import type { ItemWorld } from './item-tree.js';
import type { GeneratedBasis, OrgItem } from './items-store.js';
import { assertPartTimeInRange, type GeneratedPartTime } from './part-time-access.js';
import {
  assertSingleEnd,
  blocksDeactivation,
  newPartTimeItem,
  partTimeSources,
  persistPartTime,
  sourceIds,
  type PartTimeItem,
} from './part-time-items.js';
import { assertNoMovedReference } from './position-moves.js';
import { loadPositions, persistPosition, type PositionChange, type PositionRow } from './position-items.js';
import type { AdjustmentView, WriteContext } from './service.js';
import {
  assertTransferInRange,
  assertTransferLimit,
  captureBaseline,
  duplicate,
  EMPTY,
  newTransferRow,
  DEACTIVATION_TRANSFER,
  type TransferContent,
  type TransferGate,
} from './transfer-items.js';
import {
  auditTransfer,
  deleteTransfer,
  insertTransfer,
  nextTransferSeq,
  type TransferItem,
} from './transfer-items-store.js';

const TRANSFER_TYPE = 'cross_department';
const POSITION_LIMIT = 500;

const UNMATCHED = 'ORG_ADJUSTMENT_TRANSFER_POSITION_UNMATCHED';
const NOT_AVAILABLE = 'ORG_ADJUSTMENT_TRANSFER_NOT_AVAILABLE';
const isReason = (error: AppError, reason: string) =>
  (error.details as { reason?: string } | undefined)?.reason === reason;

/** 不披露候选：消息与细节都不带职位 ID / 名称 / 人数。 */
const unmatched = () => new AppError('CONFLICT', '目标部门没有与原职位唯一匹配的同名同职务职位', { reason: UNMATCHED });
const notAvailable = () =>
  new AppError('CONFLICT', '整支含编制或兼职记录的停用转移暂不开放', { reason: NOT_AVAILABLE });

export const STALE = '停用转移生成的人员或职位依据已变化，请在停用行上重新生成';

/** 带“转移到”的非暂存发起行才生成；连带行与暂存行不生成。 */
export const generatesTransfers = (item: OrgItem) =>
  item.adjustType === 3 &&
  !item.isStaged &&
  !item.cascadedFromItemId &&
  (item.transferToOrgId !== null || item.transferToItemId !== null);

const changedKeys = ['transferToOrgId', 'transferToItemId', 'batchTransfer', 'isStaged'] as const;
export const deactivationChanged = (before: OrgItem | null, after: OrgItem) =>
  changedKeys.some((key) => (before?.[key] ?? null) !== (after[key] ?? null));

interface PositionInfo {
  readonly id: string;
  readonly versionId: string;
  readonly orgId: string;
  readonly name: string;
  readonly postId: string | null;
}

const uuidArray = (ids: readonly string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;

/** 生效日启用的职位（取各职位在生效日的现行版本，所属组织在给定集合内）。 */
async function enabledPositionsIn(
  tx: Tx,
  tenantId: string,
  orgIds: readonly string[],
  date: string,
): Promise<PositionInfo[]> {
  if (!orgIds.length) return [];
  return rowsOf<PositionInfo>(
    await tx.execute(sql`
      SELECT v.object_id AS id, v.id AS "versionId", v.org_id AS "orgId", v.name, v.post_id AS "postId"
      FROM (
        SELECT DISTINCT ON (object_id) * FROM job_position_versions
        WHERE tenant_id=${tenantId} AND start_date <= ${date}::date AND object_id IN (
          SELECT object_id FROM job_position_versions WHERE tenant_id=${tenantId} AND org_id = ANY(${uuidArray(orgIds)})
        )
        ORDER BY object_id, start_date DESC, version_no DESC
      ) v
      WHERE v.enabled AND v.stop_date >= ${date}::date AND v.org_id = ANY(${uuidArray(orgIds)})
      ORDER BY v.object_id LIMIT ${POSITION_LIMIT + 1}`),
  );
}

export interface Source {
  readonly id: string;
  readonly versionId: string;
  readonly name: string;
  readonly postId: string | null;
}

/**
 * 目标部门里与原职位同名的启用职位，在库里按生效日、部门、名称过滤并把同职务的排在前面，最多取 2 条（P2-5）：
 * 够判“恰有 1 个同名同职务”，也不会因职位多而被截断后在内存里误判。
 */
async function namedAt(
  tx: Tx,
  tenantId: string,
  orgId: string,
  date: string,
  source: Pick<Source, 'name' | 'postId'>,
): Promise<PositionInfo[]> {
  return rowsOf<PositionInfo>(
    await tx.execute(sql`
      SELECT v.object_id AS id, v.id AS "versionId", v.org_id AS "orgId", v.name, v.post_id AS "postId"
      FROM (
        SELECT DISTINCT ON (object_id) * FROM job_position_versions
        WHERE tenant_id=${tenantId} AND start_date <= ${date}::date AND object_id IN (
          SELECT object_id FROM job_position_versions WHERE tenant_id=${tenantId} AND org_id = ${orgId}::uuid
        )
        ORDER BY object_id, start_date DESC, version_no DESC
      ) v
      WHERE v.enabled AND v.stop_date >= ${date}::date AND v.org_id = ${orgId}::uuid AND v.name = ${source.name}
      ORDER BY (v.post_id IS NOT DISTINCT FROM ${source.postId}::uuid) DESC, v.object_id LIMIT 2`),
  );
}

export type Placement =
  { readonly kind: 'match'; readonly positionId: string } | { readonly kind: 'copy'; readonly source: Source };

/**
 * 一个原职位在一个目标部门的落点（DEC-1082①）：同名同职务恰 1 个 → 匹配；目标部门没有任何同名职位（含目标是
 * 本单新增组织）→ 复制；同名异职务、多个同名同职务 → 409 且不披露候选。
 */
export async function resolvePlacement(
  tx: Tx,
  tenantId: string,
  date: string,
  orgId: string | null,
  source: Source | undefined,
): Promise<Placement> {
  if (!source) throw unmatched();
  const found = orgId ? await namedAt(tx, tenantId, orgId, date, source) : [];
  if (!found.length) return { kind: 'copy', source };
  const same = found.filter((position) => position.postId === source.postId);
  if (same.length !== 1) throw unmatched();
  return { kind: 'match', positionId: same[0]!.id };
}

export async function sourceOf(
  tx: Tx,
  tenantId: string,
  positionId: string,
  date: string,
): Promise<Source | undefined> {
  const record = await loadJobObject(tx, tenantId, 'positions', positionId, date, true);
  return record
    ? {
        id: positionId,
        versionId: record.versionId,
        name: record.name,
        postId: (record.postId as string | undefined) ?? null,
      }
    : undefined;
}

/** 复制行按（名称，职务）归并：同名同职务的多个原职位在目标部门只复制一次，避免复制出新的重名。 */
const keyOf = (source: { readonly name: string | null; readonly postId: string | null }) =>
  `${source.name}\u0000${source.postId ?? ''}`;

interface Person {
  readonly employeeId: string;
  readonly fields: PresetFields;
}

interface PlannedPerson extends Person {
  /** 匹配到的目标职位；落点是复制时为 null。 */
  readonly positionId: string | null;
  /** 落点是复制时的归并键（keyOf），否则为 null。 */
  readonly copy: string | null;
}

interface Population {
  readonly people: readonly Person[];
  readonly parts: Awaited<ReturnType<typeof partTimeSources>>;
  /** 整支启用中的职位（待停用）。 */
  readonly positions: readonly PositionInfo[];
}

type Subtree = { ids: readonly string[]; parts: Population['parts'] };

async function readSubtree(tx: Tx, { tenantId, view }: ItemWorld, item: OrgItem): Promise<Subtree> {
  const date = view.effectiveDate;
  const ids = await orgSubtreeAt(tx, tenantId, [item.targetOrgId!], date);
  return { ids, parts: await partTimeSources(tx, tenantId, { orgIds: ids }, date) };
}

/** 同次读取的结果传给生成或复核，避免在关口放行后读到新记录。 */
async function checkedSubtree(tx: Tx, world: ItemWorld, item: OrgItem) {
  const subtree = await readSubtree(tx, world, item);
  if (blocksDeactivation(subtree.parts)) throw notAvailable();
  return subtree;
}

/** 整支在生效日在职的主职人员。 */
async function peopleIn(tx: Tx, { tenantId, view }: ItemWorld, ids: readonly string[]) {
  const found = rowsOf<{ id: string }>(
    await tx.execute(sql`SELECT c.id FROM (${activeEmployees(tenantId, view.effectiveDate)}) c
      WHERE c.department_id = ANY(${uuidArray(ids)}) ORDER BY c.id LIMIT 501`),
  );
  return found.map((row) => row.id);
}

/**
 * 整支的人员与待停用职位（与落点无关，P2-4）：提交 / 执行前按它比对集合，生成也从它出发。
 * `reach` 在人员收集后、任何职位查询之前被调用，让调用方先对每名人员连同目标做授权（范围外 404 先于 409，P2-1）。
 */
async function population(
  tx: Tx,
  world: ItemWorld,
  { ids, parts }: Subtree,
  reach: (employeeIds: readonly string[]) => Promise<void>,
): Promise<Population> {
  const { tenantId, view } = world;
  const date = view.effectiveDate;
  const found = await peopleIn(tx, world, ids);
  await reach(found);
  assertTransferLimit(found.length);
  const positions = await enabledPositionsIn(tx, tenantId, ids, date);
  if (positions.length > POSITION_LIMIT) throw limitExceeded();
  const people: Person[] = [];
  for (const id of found) {
    const record = await findCurrentRecord(tx, tenantId, id, date);
    if (!record?.fields.departmentId)
      throw invalid('employeeId', '员工在生效日没有现行任职或所属部门，不能生成调动明细');
    people.push({ employeeId: id, fields: record.fields });
  }
  return { people, positions, parts };
}

/**
 * 默认落点（DEC-1082①，§8.4，P2-11）：整支每个启用职位（含无人任职的）都在“转移到”部门走匹配或复制，
 * 再按人员现职位关联；现职位不在启用集合里的人单独解析。同键复制只落一行，无人任职的来源排在前面，
 * 分批改目标清理复制行时据此保留无人职位的默认复制（`pruneCopies`）。
 */
async function placements(tx: Tx, tenantId: string, date: string, orgId: string | null, pop: Population) {
  const placed = new Map<string, Placement>();
  const resolve = async (id: string, source?: Source) => {
    if (!placed.has(id))
      placed.set(
        id,
        await resolvePlacement(tx, tenantId, date, orgId, source ?? (await sourceOf(tx, tenantId, id, date))),
      );
    return placed.get(id)!;
  };
  const held = new Set(pop.people.map((person) => person.fields.positionId));
  const ordered = [...pop.positions.filter((info) => !held.has(info.id)), ...pop.positions];
  for (const info of ordered) await resolve(info.id, info);
  const people: PlannedPerson[] = [];
  for (const person of pop.people) {
    const current = person.fields.positionId ?? null;
    const placement = current ? await resolve(current) : null;
    const positionId = placement?.kind === 'match' ? placement.positionId : null;
    people.push({ ...person, positionId, copy: placement?.kind === 'copy' ? keyOf(placement.source) : null });
  }
  for (const part of pop.parts.values()) if (part.positionId) await resolve(part.positionId);
  const copies = new Map<string, Source>();
  for (const placement of placed.values()) {
    if (placement.kind === 'copy' && !copies.has(keyOf(placement.source)))
      copies.set(keyOf(placement.source), placement.source);
  }
  return { people, copies, placed };
}

async function transferType(tx: Tx, tenantId: string, date: string) {
  const type = (await readTransferCatalog(tx, tenantId, date)).types.find((entry) => entry.code === TRANSFER_TYPE);
  if (type) return type;
  throw new AppError('VALIDATION_FAILED', '预置调动类型“跨部门调动”已停用，请先启用后再生成停用转移明细', {
    reason: 'ORG_ADJUSTMENT_DEACTIVATION_TRANSFER_TYPE_DISABLED',
  });
}

/** 系统生成的职位明细行（停用 / 复制）：随来源停用行，不能单独改删。 */
const generatedPosition = (
  ctx: WriteContext,
  view: AdjustmentView,
  lead: OrgItem,
  seq: number,
  fields: Pick<PositionRow, 'adjustType'> & Partial<PositionRow>,
) =>
  ({
    id: randomUUID(),
    tenantId: ctx.tenantId,
    adjustmentId: view.id,
    seq,
    targetPositionId: null,
    sourcePositionId: null,
    baseVersionId: null,
    orgId: null,
    orgItemId: null,
    name: null,
    postId: null,
    parentPositionId: null,
    parentSpecified: false,
    generatedByItemId: lead.id,
    createdPositionId: null,
    execPhase: 0,
    executionResult: null,
    executionReason: null,
    executionMessage: null,
    ...fields,
  }) satisfies PositionRow;

const stopPosition = (ctx: WriteContext, view: AdjustmentView, lead: OrgItem, info: PositionInfo, seq: number) =>
  generatedPosition(ctx, view, lead, seq, { adjustType: 3, targetPositionId: info.id, baseVersionId: info.versionId });

/** 复制行走 11d1 职位明细的“复制”类型：名称、职务显式写入（与复制补齐同值），其余字段由执行器按原职位版本带出。 */
const copyPosition = (
  ctx: WriteContext,
  view: AdjustmentView,
  lead: OrgItem,
  source: Source,
  target: { readonly orgId: string | null; readonly orgItemId: string | null },
  seq: number,
) =>
  generatedPosition(ctx, view, lead, seq, {
    adjustType: 4,
    sourcePositionId: source.id,
    baseVersionId: source.versionId,
    name: source.name,
    postId: source.postId,
    ...target,
  });

/** 旧侧兼职的判权：默认单独判，改目标时与新侧合并判（DEC-1607）。 */
type JudgeParts = (old: readonly PartTimeItem[], primary: () => Promise<void>) => Promise<GeneratedPartTime[]>;

/** 删掉一个停用行生成的人员调动行（可选）与职位行（停用 + 复制）；返回被删的行。 */
async function dropRows(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  leadId: string,
  judge: JudgeParts = (old, primary) => gate.authorizeParts(tx, world.view, old, primary),
): Promise<{ transfers: TransferItem[]; positions: PositionChange[]; removedPartTimes: GeneratedPartTime[] }> {
  const scope = { adjustmentId: world.view.id, subjectOrgId: world.view.approvalSubjectOrgId };
  const transfers = world.transfers.filter(
    (row) => row.generatedByItemId === leadId && row.generatedReason === DEACTIVATION_TRANSFER,
  );
  const parts = world.partTimes.filter((row) => row.generatedByItemId === leadId);
  const removedPartTimes = await judge(parts, () => gate.generated().rejudgeRemoved(tx, world.view, transfers));
  const positions = world.positions
    .filter((row) => row.generatedByItemId === leadId)
    .map((before): PositionChange => ({ before, after: null }));
  await gate.authorizePositions(tx, world.view, positions);

  // DEC-1601①：整组删除授权后再查手写引用，回执不披露引用行。
  const deleting = new Set(positions.map(({ before }) => before!.id));
  const referenced = [...world.transfers, ...world.partTimes].some(
    (row) => !row.generatedByItemId && row.positionItemId && deleting.has(row.positionItemId),
  );
  if (referenced) throw new AppError('CONFLICT', '职位明细已被引用', { reason: 'ORG_ADJUSTMENT_ITEM_REFERENCED' });
  if (ctx.judgeOnly) return { transfers, positions, removedPartTimes };

  for (const row of transfers) {
    await deleteTransfer(tx, row);
    await auditTransfer(tx, ctx, 'org-adjustment.transfer-item.delete', scope, row, null);
  }
  for (const before of parts) await persistPartTime(tx, ctx, world.view, { before, after: null });
  for (const change of positions) await persistPosition(tx, ctx, world.view, change);
  return { transfers, positions, removedPartTimes };
}

const duplicatePosition = () =>
  new AppError('CONFLICT', '本单已有该职位的调整明细', { reason: 'ORG_ADJUSTMENT_ITEM_DUPLICATE' });
const limitExceeded = () =>
  new AppError('PAYLOAD_TOO_LARGE', `职位明细最多 ${POSITION_LIMIT} 条`, {
    reason: 'ORG_ADJUSTMENT_LIMIT_EXCEEDED',
  });

/**
 * 生成的职位行（停用 + 复制）与已有职位行合并校验（P2-7）：一并计入 500 条上限、与手写明细的同一职位互斥、
 * 被调动引用的职位不能被同单搬走；任何一条不满足都在写库前拒绝，整条命令回滚。`rest` 是不含本停用行生成行的职位明细。
 */
async function assertPositionRows(
  tx: Tx,
  world: ItemWorld,
  rest: readonly PositionRow[],
  stops: readonly PositionInfo[],
  copies: number,
  referenced: ReadonlySet<string>,
) {
  if (rest.length + stops.length + copies > POSITION_LIMIT) throw limitExceeded();
  const stopIds = new Set(stops.map((info) => info.id));
  if (rest.some((row) => row.targetPositionId && stopIds.has(row.targetPositionId))) throw duplicatePosition();
  await assertNoMovedReference(tx, world.tenantId, world.view, referenced, rest);
}

/** 先按原职位是否为空判字段写权，此时尚未查询候选职位。 */
function partTimeSides(parts: Population['parts'], item: OrgItem, date: string) {
  return [...parts.values()].map((source) => ({
    employeeId: source.employeeId,
    operation: 3,
    partTimeRecordId: source.id,
    baseDepartmentId: source.departmentId,
    departmentId: item.transferToOrgId,
    departmentItemId: item.transferToItemId,
    positionId: source.positionId,
    positionItemId: null,
    endDate: addDays(date, -1),
  }));
}

function planPartTimes(
  world: ItemWorld,
  item: OrgItem,
  parts: Population['parts'],
  placed: ReadonlyMap<string, Placement>,
  copyRows: ReadonlyMap<string, PositionRow>,
) {
  const rows = [...world.partTimes];
  for (const source of parts.values()) {
    const placement = source.positionId ? placed.get(source.positionId) : null;
    const input = {
      operation: 3 as const,
      employeeId: source.employeeId,
      partTimeRecordId: source.id,
      departmentId: item.transferToOrgId ?? undefined,
      departmentItemId: item.transferToItemId ?? undefined,
      positionId: placement?.kind === 'match' ? placement.positionId : null,
      positionItemId: placement?.kind === 'copy' ? copyRows.get(keyOf(placement.source))!.id : null,
    };
    const row = newPartTimeItem(world.tenantId, world.view, rows, input, { ...source.base!, source });
    row.generatedByItemId = item.id;
    assertSingleEnd(rows, row);
    assertPartTimeInRange(world, row, source.departmentId);
    rows.push(row);
  }
  return rows.slice(world.partTimes.length);
}

/** 职位行落库后给出保存人员用的门禁；快照里不落库，改从内存里取复制行（F-800）。 */
async function savingGate(
  tx: Tx,
  ctx: WriteContext,
  { view, positions }: ItemWorld,
  gate: TransferGate,
  changes: readonly PositionChange[],
) {
  if (ctx.judgeOnly) return gate.generated({ positions: [...positions, ...changes.map(({ after }) => after!)] });
  for (const change of changes) await persistPosition(tx, ctx, view, change);
  return gate.generated();
}

/** 生成的调动行共用的内容；职位、职务、职级、经理按人另填。 */
const draftFor = (item: OrgItem, formId: string): TransferContent => ({
  ...EMPTY,
  departmentId: item.transferToOrgId,
  departmentItemId: item.transferToItemId,
  transferTypeCode: TRANSFER_TYPE,
  formId,
});

export async function generate(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  item: OrgItem,
  subtree: Subtree,
  formId: string,
): Promise<GeneratedBasis> {
  const generated = gate.generated();
  const view = world.view;
  const kept = world.transfers;
  const target = { orgId: item.transferToOrgId, orgItemId: item.transferToItemId };
  const base = draftFor(item, formId);
  // 授权先判（P2-1）：每名人员连同“转移到”目标按调动同一套目标任职范围判过，才查任何候选职位
  let createdPartTimes: GeneratedBasis['createdPartTimes'];
  const { parts } = subtree;
  const pop = await population(tx, world, subtree, async (employees) => {
    const primary = async () => {
      for (const id of employees) await generated.reach(tx, id, { view, draft: base });
    };
    const sides = partTimeSides(parts, item, view.effectiveDate);
    createdPartTimes = await gate.authorizeParts(tx, view, sides, primary, parts);
    if ([...parts.values()].some((source) => !source.base)) throw notAvailable();
  });
  const positions = pop.positions;
  const { people, copies, placed } = await placements(tx, ctx.tenantId, view.effectiveDate, target.orgId, pop);
  assertTransferLimit(kept.length + people.length);
  const taken = new Set(kept.map((row) => row.employeeId));
  const clash = people.find((person) => taken.has(person.employeeId));
  if (clash) throw duplicate(clash.employeeId);
  const matched = new Set(people.flatMap((person) => (person.positionId ? [person.positionId] : [])));
  await assertPositionRows(tx, world, world.positions, positions, copies.size, matched);
  // 职位行先落库：人员调动按复制行的明细 ID 引用它，保存人员时从库里读到
  const last = world.positions.reduce((max, row) => Math.max(max, row.seq), 0);
  const copyRows = new Map(
    [...copies].map(([key, source], index) => [key, copyPosition(ctx, view, item, source, target, last + index + 1)]),
  );
  const partTimes = planPartTimes(world, item, pop.parts, placed, copyRows);
  const changes = [
    ...copyRows.values(),
    ...positions.map((info, index) => stopPosition(ctx, view, item, info, last + copies.size + index + 1)),
  ].map((after): PositionChange => ({ before: null, after }));
  await gate.authorizePositions(tx, view, changes);
  const saving = await savingGate(tx, ctx, world, gate, changes);
  const prepared = [];
  for (const person of people) {
    const draft: TransferContent = {
      ...base,
      positionId: person.positionId,
      positionItemId: person.copy ? copyRows.get(person.copy)!.id : null,
      postId: person.fields.postId ?? null,
      levelId: person.fields.levelId ?? null,
      directManagerId: person.fields.directManagerId ?? null,
    };
    prepared.push({ person, draft, input: await saving.save(tx, view, person.employeeId, draft, null) });
  }
  const created: TransferItem[] = [];
  if (ctx.judgeOnly) return { removed: [], created, positions: changes, createdPartTimes };
  const scope = { adjustmentId: view.id, subjectOrgId: view.approvalSubjectOrgId };
  for (const { person, draft, input } of prepared) {
    const base = await captureBaseline(tx, ctx.tenantId, person.employeeId, view.effectiveDate);
    const seq = await nextTransferSeq(tx, ctx.tenantId, view.id);
    const row = newTransferRow(ctx, view.id, person.employeeId, draft, input, seq, base, {
      itemId: item.id,
      reason: DEACTIVATION_TRANSFER,
    });
    assertTransferInRange(world, row, base.departmentId);
    await insertTransfer(tx, row);
    await auditTransfer(tx, ctx, 'org-adjustment.transfer-item.create', scope, null, row);
    created.push(row);
  }
  for (const after of partTimes) await persistPartTime(tx, ctx, view, { before: null, after });
  return { removed: [], created, positions: changes, createdPartTimes };
}

/**
 * DEC-1607、1616：改目标且关口放行、任一侧有兼职时，两侧兼职并成一组，全部可达后判主职（旧在前、新在后），最后判兼职写权；
 * 其余情况返回空，旧侧单独判。调动类型停用的 400 仍排在旧侧主职之后，不抢在范围外的 404 之前。
 * DEC-1621：提前读的整支只选路径、只多判一遍新侧的权；关口和生成一律用旧侧处理完之后的读取，并按那次读取再判权。
 */
async function mergedJudge(tx: Tx, world: ItemWorld, gate: TransferGate, item: OrgItem) {
  const { tenantId, view } = world;
  const { ids, parts } = await readSubtree(tx, world, item);
  const own = world.partTimes.some((row) => row.generatedByItemId === item.id);
  if (blocksDeactivation(parts) || !(parts.size || own)) return undefined;
  const judge: JudgeParts = async (old, oldPrimary) => {
    const both = async () => {
      await oldPrimary();
      const draft = draftFor(item, (await transferType(tx, tenantId, view.effectiveDate)).formId);
      for (const id of await peopleIn(tx, world, ids)) await gate.generated().reach(tx, id, { view, draft });
    };
    const prior = await partTimeSources(tx, tenantId, sourceIds(old), view.effectiveDate);
    const rows = [...old, ...partTimeSides(parts, item, view.effectiveDate)];
    return (await gate.authorizeParts(tx, view, rows, both, new Map([...prior, ...parts]))).slice(0, old.length);
  };
  return judge;
}

/**
 * 停用行写入 / 删除后同步生成行：`world.items` 须是改后的明细；`done` 是 `syncHeadRows` 已删 / 已建的调动行
 * （不含停用转移），这里统一检查本停用行生成的调动、兼职和职位行，再按当前选项重新生成。
 * 删除时 `after` 为 null，职位行必须在删组织行前删掉（外键）。
 */
export async function syncDeactivationRows(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  before: OrgItem | null,
  after: OrgItem | null,
  done: GeneratedBasis,
): Promise<GeneratedBasis> {
  const lead = after ?? before;
  if (!lead || lead.adjustType !== 3 || lead.cascadedFromItemId) return done;
  if (after && before && !deactivationChanged(before, after)) return done;
  const live = {
    ...world,
    transfers: [...world.transfers.filter((row) => !done.removed.includes(row)), ...done.created],
  };
  const merged = before && after && generatesTransfers(after) ? await mergedJudge(tx, world, gate, after) : undefined;
  const dropped = await dropRows(tx, ctx, live, gate, lead.id, merged);
  const removed = [...done.removed, ...dropped.transfers];
  const positions = [...(done.positions ?? []), ...dropped.positions];
  const { removedPartTimes } = dropped;
  if (!after || !generatesTransfers(after)) return { ...done, removed, positions, removedPartTimes };
  const kept = live.transfers.filter((row) => !dropped.transfers.includes(row));
  const rest = world.positions.filter((row) => row.generatedByItemId !== after.id);
  const partTimes = world.partTimes.filter((row) => row.generatedByItemId !== after.id);
  const type = await transferType(tx, ctx.tenantId, world.view.effectiveDate);
  const subtree = await checkedSubtree(tx, world, after);
  const remaining = { ...live, transfers: kept, positions: rest, partTimes };
  const made = await generate(tx, ctx, remaining, gate, after, subtree, type.formId);
  return {
    removedPartTimes,
    createdPartTimes: made.createdPartTimes,
    removed,
    created: [...done.created, ...made.created],
    positions: [...positions, ...(made.positions ?? [])],
  };
}

type StoredRow = Pick<
  TransferItem,
  'employeeId' | 'departmentId' | 'departmentItemId' | 'positionId' | 'positionItemId'
>;

/**
 * 一行调动的职位引用是否仍是按“该人当前职位 × 该行实际目标部门”算出的落点（P2-4）：
 * 匹配 → 引用的就是现在唯一匹配的职位；复制 → 引用同来源行生成的复制行、目标一致、名称与职务一致。
 * 目标部门新增了同名职位、被匹配的职位改名 / 停用、原职位变了都会让它不成立。提交 / 审批前与执行前共用；
 * 执行时 `orgId` 传已解析的正式部门 ID（目标是同单新增组织时，它此时已建成，可能已有同名职位）。
 */
export async function placementHolds(
  tx: Tx,
  tenantId: string,
  date: string,
  row: StoredRow | PartTimeItem,
  copies: readonly PositionRow[],
  orgId: string | null = row.departmentId,
): Promise<boolean> {
  const current =
    'partTimeRecordId' in row
      ? row.basePositionId
      : (await findCurrentRecord(tx, tenantId, row.employeeId, date))?.fields.positionId;
  if (!current) return !row.positionId && !row.positionItemId;
  let placement: Placement;
  try {
    placement = await resolvePlacement(tx, tenantId, date, orgId, await sourceOf(tx, tenantId, current, date));
  } catch (error) {
    if (error instanceof AppError && isReason(error, UNMATCHED)) return false;
    throw error;
  }
  if (placement.kind === 'match') return row.positionId === placement.positionId && !row.positionItemId;
  const copy = copies.find((entry) => entry.id === row.positionItemId);
  return (
    !!copy &&
    !row.positionId &&
    copy.orgId === row.departmentId &&
    copy.orgItemId === row.departmentItemId &&
    keyOf(copy) === keyOf(placement.source)
  );
}

/** 复制行仍成立：落点部门（执行时传已解析的正式 ID）还没有同名职位；目标是未建成的新增组织时恒成立。 */
export async function copyHolds(tx: Tx, tenantId: string, date: string, copy: PositionRow, orgId = copy.orgId) {
  return !orgId || !(await namedAt(tx, tenantId, orgId, date, { name: copy.name ?? '', postId: copy.postId })).length;
}

type DefaultTarget = Pick<OrgItem, 'transferToOrgId' | 'transferToItemId'>;

const atTarget = (row: PositionRow, item: DefaultTarget) =>
  row.orgId === item.transferToOrgId && row.orgItemId === item.transferToItemId;

/**
 * 无人任职的启用职位在默认目标仍有落点（P2-11）：复制 → 须有同键复制行；匹配 → 唯一同名同职务仍在（被匹配的职位
 * 改名 / 停用 / 改职务都会让它不成立）；有人任职的由逐行调动的 `placementHolds` 判。提交 / 审批前与执行前共用；
 * 执行时 `orgId` 传已解析的正式部门 ID。
 */
export async function idleHolds(
  tx: Tx,
  tenantId: string,
  date: string,
  source: Source | undefined,
  copies: readonly PositionRow[],
  target: DefaultTarget,
  orgId = target.transferToOrgId,
): Promise<boolean> {
  if (source && (await hasPositionIncumbents(tx, { tenantId, positionId: source.id, asOf: date }))) return true;
  let placement: Placement;
  try {
    placement = await resolvePlacement(tx, tenantId, date, orgId, source);
  } catch (error) {
    if (error instanceof AppError && isReason(error, UNMATCHED)) return false;
    throw error;
  }
  if (placement.kind === 'match') return true;
  const key = keyOf(placement.source);
  return copies.some((row) => atTarget(row, target) && keyOf(row) === key);
}

/**
 * 依据核对（P2-4、P2-11）：整支人员与源职位集合只比集合；无人任职的启用职位在默认目标仍须有同键复制或唯一匹配；
 * 每条复制行仍成立；每条调动行按它自己的目标逐行重判落点。
 */
async function basisHolds(
  tx: Tx,
  world: ItemWorld,
  item: OrgItem,
  rows: readonly TransferItem[],
  stored: readonly PositionRow[],
  subtree: Subtree,
) {
  const { tenantId } = world;
  const date = world.view.effectiveDate;
  const pop = await population(tx, world, subtree, async () => undefined);
  const people = new Set(rows.map((row) => row.employeeId));
  const disabled = new Set(stored.filter((row) => row.adjustType === 3).map((row) => row.targetPositionId));
  if (
    pop.people.length !== people.size ||
    !pop.people.every((person) => people.has(person.employeeId)) ||
    pop.positions.length !== disabled.size ||
    !pop.positions.every((info) => disabled.has(info.id))
  )
    return false;
  const copies = stored.filter((row) => row.adjustType === 4);
  // 审批同批改期，整支、基线与职位均按候选（改后）日期重判；原段截止也必须随之成立。
  const parts = world.partTimes.filter((row) => row.generatedByItemId === item.id);
  if (parts.length !== pop.parts.size) return false;
  for (const row of parts) {
    const source = pop.parts.get(row.partTimeRecordId!);
    if (!source || source.employeeId !== row.employeeId || source.base?.revision !== row.baseRecordRevision)
      return false;
    if (row.operation !== 3 || row.endDate !== addDays(date, -1)) return false;
    if (row.departmentId !== item.transferToOrgId || row.departmentItemId !== item.transferToItemId) return false;
    if (row.basePositionId !== source.positionId || row.baseDepartmentId !== source.departmentId) return false;
    if (!(await placementHolds(tx, tenantId, date, row, copies))) return false;
    pop.parts.delete(source.id);
  }
  for (const info of pop.positions) if (!(await idleHolds(tx, tenantId, date, info, copies, item))) return false;
  for (const copy of copies) if (!(await copyHolds(tx, tenantId, date, copy))) return false;
  for (const row of rows) if (!(await placementHolds(tx, tenantId, date, row, copies))) return false;
  return true;
}

/**
 * 提交 / 审批前复核（P2-06 同口径）：依据有一项不成立即 409，提示在停用行重新生成（`basisHolds`）。
 * 整支含编制 / 兼职是另一种 409（NOT_AVAILABLE），照原样抛出而不是折成“依据已变”（P2-8）。
 * 带“转移到”的停用行没有生成行也算依据已变（整支原本有人 / 有职位）。
 */
export async function deactivationBasisIssues(tx: Tx, world: ItemWorld, item: OrgItem): Promise<ItemIssue[]> {
  if (!generatesTransfers(item)) return [];
  const rows = world.transfers.filter(
    (row) => row.generatedByItemId === item.id && row.generatedReason === DEACTIVATION_TRANSFER,
  );
  let holds: boolean;
  try {
    holds = await basisHolds(
      tx,
      world,
      item,
      rows,
      world.positions.filter((row) => row.generatedByItemId === item.id),
      await checkedSubtree(tx, world, item),
    );
  } catch (error) {
    if (!(error instanceof AppError) || isReason(error, NOT_AVAILABLE)) throw error;
    holds = false;
  }
  if (holds) return [];
  const where = rows.length
    ? rows.map((row) => ({ section: 'transfer' as const, itemId: row.id }))
    : [{ section: 'org' as const, itemId: item.id }];
  return where.map((entry) => ({ ...entry, reason: BASELINE_CHANGED, message: STALE }));
}

/** 分批改目标需要的复制来源：目标部门没有同名职位时由写服务落一条复制行（`ensureCopyRow`）。 */
export interface CopyNeed {
  readonly source: Source;
}

/**
 * 改目标后该人的职位引用只按新部门重算（DEC-1082②）：原职位在新部门恰有 1 个同名同职务 → 匹配；没有同名 → 复制；
 * 其余 409 且不披露候选。目标是本单新增组织（只有 departmentItemId）时没有现成职位，同样复制。
 * 匹配到的职位与手写行、生成同走一条引用校验：同单已有把它搬走的职位明细即 409（P2-3）。
 */
export async function retargetPosition(
  tx: Tx,
  world: ItemWorld,
  row: TransferItem,
  draft: TransferContent,
): Promise<{ draft: TransferContent; copy: CopyNeed | null }> {
  const { tenantId, view } = world;
  const record = await findCurrentRecord(tx, tenantId, row.employeeId, view.effectiveDate);
  const current = record?.fields.positionId ?? null;
  const none = { ...draft, positionId: null, positionItemId: null };
  if (!current) return { draft: none, copy: null };
  const source = await sourceOf(tx, tenantId, current, view.effectiveDate);
  const placement = await resolvePlacement(tx, tenantId, view.effectiveDate, draft.departmentId ?? null, source);
  if (placement.kind === 'copy') return { draft: none, copy: { source: placement.source } };
  await assertNoMovedReference(tx, tenantId, view, new Set([placement.positionId]), world.positions);
  return { draft: { ...none, positionId: placement.positionId }, copy: null };
}

/**
 * 分批改目标落在“复制”时：复用同来源行已生成的同目标同名复制行，没有就新建一条（授权、审计同生成时）。
 * 新建的行随 `change` 返回，计入本命令的内部回执；500 条上限在命令收尾统一判（`settleCopies`，P2-7）。
 */
export async function ensureCopyRow(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  row: TransferItem,
  draft: TransferContent,
  need: CopyNeed,
): Promise<{ row: PositionRow; change: PositionChange | null }> {
  const key = keyOf(need.source);
  const target = { orgId: draft.departmentId ?? null, orgItemId: draft.departmentItemId ?? null };
  const found = world.positions.find(
    (entry) =>
      entry.generatedByItemId === row.generatedByItemId &&
      entry.adjustType === 4 &&
      entry.orgId === target.orgId &&
      entry.orgItemId === target.orgItemId &&
      keyOf(entry) === key,
  );
  if (found) return { row: found, change: null };
  const lead = world.items.find((item) => item.id === row.generatedByItemId)!;
  const seq = world.positions.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1;
  const change: PositionChange = { before: null, after: copyPosition(ctx, world.view, lead, need.source, target, seq) };
  await gate.authorizePositions(tx, world.view, [change]);
  await persistPosition(tx, ctx, world.view, change);
  return { row: change.after!, change };
}

/**
 * 分批改目标后，不再被任何调动行引用的生成复制行随之删除（否则会白复制一个职位）；
 * 默认目标上来源职位无人任职的复制是该职位自己的落点（P2-11），保留。返回被删的行。
 */
async function pruneCopies(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  leadId: string,
  transfers: readonly TransferItem[],
  positions: readonly PositionRow[],
): Promise<PositionChange[]> {
  const used = new Set(transfers.map((row) => row.positionItemId));
  for (const row of world.partTimes) used.add(row.positionItemId);
  const lead = world.items.find((item) => item.id === leadId)!;
  const orphans: PositionChange[] = [];
  for (const row of positions) {
    if (row.generatedByItemId !== leadId || row.adjustType !== 4 || used.has(row.id)) continue;
    const asOf = world.view.effectiveDate;
    const vacant =
      atTarget(row, lead) &&
      !(await hasPositionIncumbents(tx, { tenantId: world.tenantId, positionId: row.sourcePositionId!, asOf }));
    if (!vacant) orphans.push({ before: row, after: null });
  }
  if (!orphans.length) return [];
  await gate.authorizePositions(tx, world.view, orphans);
  for (const change of orphans) await persistPosition(tx, ctx, world.view, change);
  return orphans;
}

/**
 * 分批改目标的职位明细收尾：清理复制行后按命令结束时的条数（保留 + 新增 − 删除）判 500 条上限，超出整条回滚（P2-7）；
 * 返回本命令实际新增与删除的职位明细，写进内部回执，供同键重放按两侧复核当前授权（P2-12）。
 */
export async function settleCopies(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  after: TransferItem,
  added: PositionChange | null,
): Promise<PositionChange[]> {
  const transfers = world.transfers.map((row) => (row.id === after.id ? after : row));
  const positions = await loadPositions(tx, ctx.tenantId, world.view.id);
  const removed = await pruneCopies(tx, ctx, world, gate, after.generatedByItemId!, transfers, positions);
  if (positions.length - removed.length > POSITION_LIMIT) throw limitExceeded();
  return [...(added ? [added] : []), ...removed];
}
