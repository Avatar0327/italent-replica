/**
 * 非空部门停用转移生成（R2-T08 §8.4，DEC-1082，BE-11d2）。
 * 停用行选了“转移到”目标部门时，在写组织明细的同一事务里为整支在职人员生成调动行、为整支启用中的职位生成停用行：
 *  - 调动行：部门取目标部门，类型取预置“跨部门调动”、表单取该类型默认表单，职务 / 职级 / 直线经理保持现值；
 *  - 职位引用（DEC-1082①，02_已确认决策 L1172）：目标部门恰有 1 个同名同职务的启用职位 → 匹配；目标部门没有任何同名
 *    职位 → 复制：生成职位明细（新增 / 复制类型）走 11d1 职位明细链，人员调动引用这条明细；只有同名异职务、或有多个
 *    同名同职务 → 整单 409，响应体不带任何候选明细。复制行同样计入 500 条上限、与同一职位的手写明细互斥；
 *  - 整支含编制或兼职记录仍 409（ORG_ADJUSTMENT_TRANSFER_NOT_AVAILABLE），留给 11e / 11e2。
 * 候选人员先逐个过授权链（范围外 404），再判上限、重复与职位匹配，次序同 head-change.ts，错误才不会泄露范围外信息。
 * 分批改目标（批量转移开）时，该人的职位引用只按他新部门重算（DEC-1082②）。
 */
import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { hasCapacityFrom } from '../establishment/capacity-exists.js';
import { activeEmployees } from '../employment/org-people.js';
import { countDepartmentPartTimes } from '../employment/part-time/store.js';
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
import { assertNoMovedReference } from './position-moves.js';
import { persistPosition, type PositionChange, type PositionRow } from './position-items.js';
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
async function namedAt(tx: Tx, tenantId: string, orgId: string, date: string, source: Source): Promise<PositionInfo[]> {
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

async function sourceOf(tx: Tx, tenantId: string, positionId: string, date: string): Promise<Source | undefined> {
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
const copyKey = (name: string | null, postId: string | null) => `${name}\u0000${postId ?? ''}`;

interface Person {
  readonly employeeId: string;
  readonly fields: PresetFields;
}

interface PlannedPerson extends Person {
  /** 匹配到的目标职位；落点是复制时为 null。 */
  readonly positionId: string | null;
  /** 落点是复制时的归并键（copyKey），否则为 null。 */
  readonly copy: string | null;
}

interface Plan {
  readonly people: readonly PlannedPerson[];
  readonly positions: readonly PositionInfo[];
  readonly copies: ReadonlyMap<string, Source>;
}

/**
 * 算出整支的人员、落点（匹配 / 复制）和待停用职位，不写库。`reach` 在人员收集后、匹配之前被调用，
 * 让调用方先对每名人员做范围复核（范围外 404 先于任何职位匹配的 409）。
 */
async function plan(
  tx: Tx,
  world: ItemWorld,
  item: OrgItem,
  reach: (employeeIds: readonly string[]) => Promise<void>,
): Promise<Plan> {
  const { tenantId, view } = world;
  const date = view.effectiveDate;
  const ids = await orgSubtreeAt(tx, tenantId, [item.targetOrgId!], date);
  if (
    (await hasCapacityFrom(tx, tenantId, ids, date)) ||
    [...(await countDepartmentPartTimes(tx, tenantId, ids, date)).values()].some((n) => n > 0)
  )
    throw notAvailable();
  const found = rowsOf<{ id: string }>(
    await tx.execute(sql`SELECT c.id FROM (${activeEmployees(tenantId, date)}) c
      WHERE c.department_id = ANY(${uuidArray(ids)}) ORDER BY c.id LIMIT 501`),
  );
  await reach(found.map((row) => row.id));
  assertTransferLimit(found.length);
  const positions = await enabledPositionsIn(tx, tenantId, ids, date);
  if (positions.length > POSITION_LIMIT) throw limitExceeded();
  const placed = new Map<string, Placement>();
  const copies = new Map<string, Source>();
  const people: PlannedPerson[] = [];
  for (const { id } of found) {
    const record = await findCurrentRecord(tx, tenantId, id, date);
    if (!record?.fields.departmentId)
      throw invalid('employeeId', '员工在生效日没有现行任职或所属部门，不能生成调动明细');
    const current = record.fields.positionId ?? null;
    let placement: Placement | null = null;
    if (current) {
      if (!placed.has(current)) {
        const source = await sourceOf(tx, tenantId, current, date);
        placed.set(current, await resolvePlacement(tx, tenantId, date, item.transferToOrgId, source));
      }
      placement = placed.get(current)!;
    }
    const copy = placement?.kind === 'copy' ? copyKey(placement.source.name, placement.source.postId) : null;
    if (placement?.kind === 'copy' && !copies.has(copy!)) copies.set(copy!, placement.source);
    people.push({
      employeeId: id,
      fields: record.fields,
      positionId: placement?.kind === 'match' ? placement.positionId : null,
      copy,
    });
  }
  return { people, positions, copies };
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

/** 删掉一个停用行生成的人员调动行（可选）与职位行（停用 + 复制）；返回被删的行。 */
async function dropRows(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  leadId: string,
): Promise<{ transfers: TransferItem[]; positions: PositionChange[] }> {
  const scope = { adjustmentId: world.view.id, subjectOrgId: world.view.approvalSubjectOrgId };
  const transfers = world.transfers.filter(
    (row) => row.generatedByItemId === leadId && row.generatedReason === DEACTIVATION_TRANSFER,
  );
  for (const row of transfers) {
    await gate.generated().remove(tx, world.view, row);
    await deleteTransfer(tx, row);
    await auditTransfer(tx, ctx, 'org-adjustment.transfer-item.delete', scope, row, null);
  }
  const positions = world.positions
    .filter((row) => row.generatedByItemId === leadId)
    .map((before): PositionChange => ({ before, after: null }));
  await gate.authorizePositions(tx, world.view, positions);
  for (const change of positions) await persistPosition(tx, ctx, world.view, change);
  return { transfers, positions };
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

async function generate(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  item: OrgItem,
  kept: readonly TransferItem[],
): Promise<GeneratedBasis> {
  const generated = gate.generated();
  const { people, positions, copies } = await plan(tx, world, item, async (ids) => {
    for (const id of ids) await generated.reach(tx, id);
  });
  const view = world.view;
  const type = await transferType(tx, ctx.tenantId, view.effectiveDate);
  assertTransferLimit(kept.length + people.length);
  const taken = new Set(kept.map((row) => row.employeeId));
  const clash = people.find((person) => taken.has(person.employeeId));
  if (clash) throw duplicate(clash.employeeId);
  const matched = new Set(people.flatMap((person) => (person.positionId ? [person.positionId] : [])));
  await assertPositionRows(tx, world, world.positions, positions, copies.size, matched);
  // 职位行先落库：人员调动按复制行的明细 ID 引用它，保存人员时从库里读到
  const last = world.positions.reduce((max, row) => Math.max(max, row.seq), 0);
  const target = { orgId: item.transferToOrgId, orgItemId: item.transferToItemId };
  const copyRows = new Map(
    [...copies].map(([key, source], index) => [key, copyPosition(ctx, view, item, source, target, last + index + 1)]),
  );
  const changes = [
    ...copyRows.values(),
    ...positions.map((info, index) => stopPosition(ctx, view, item, info, last + copies.size + index + 1)),
  ].map((after): PositionChange => ({ before: null, after }));
  await gate.authorizePositions(tx, view, changes);
  for (const change of changes) await persistPosition(tx, ctx, view, change);
  const prepared = [];
  for (const person of people) {
    const draft: TransferContent = {
      ...EMPTY,
      departmentId: item.transferToOrgId,
      departmentItemId: item.transferToItemId,
      positionId: person.positionId,
      positionItemId: person.copy ? copyRows.get(person.copy)!.id : null,
      postId: person.fields.postId ?? null,
      levelId: person.fields.levelId ?? null,
      directManagerId: person.fields.directManagerId ?? null,
      transferTypeCode: TRANSFER_TYPE,
      formId: type.formId,
    };
    prepared.push({ person, draft, input: await generated.save(tx, view, person.employeeId, draft, null) });
  }
  const scope = { adjustmentId: view.id, subjectOrgId: view.approvalSubjectOrgId };
  const created: TransferItem[] = [];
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
  return { removed: [], created, positions: changes };
}

/**
 * 停用行写入 / 删除后同步生成行：`world.items` 须是改后的明细；`done` 是 `syncHeadRows` 已删 / 已建的调动行
 * （它按来源行外键先删过一遍），这里在其基础上再删本停用行的职位行，并按当前选项重新生成。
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
  const dropped = await dropRows(tx, ctx, live, gate, lead.id);
  const removed = [...done.removed, ...dropped.transfers];
  const positions = [...(done.positions ?? []), ...dropped.positions];
  if (!after || !generatesTransfers(after)) return { ...done, removed, positions };
  const kept = live.transfers.filter((row) => !dropped.transfers.includes(row));
  const rest = world.positions.filter((row) => row.generatedByItemId !== after.id);
  const made = await generate(tx, ctx, { ...live, transfers: kept, positions: rest }, gate, after, kept);
  return {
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
 * 目标部门新增了同名职位、被匹配的职位改名 / 停用、原职位变了都会让它不成立。提交 / 审批前与执行前共用。
 */
export async function placementHolds(
  tx: Tx,
  tenantId: string,
  date: string,
  row: StoredRow,
  copies: readonly PositionRow[],
): Promise<boolean> {
  const record = await findCurrentRecord(tx, tenantId, row.employeeId, date);
  const current = record?.fields.positionId ?? null;
  if (!current) return !row.positionId && !row.positionItemId;
  let placement: Placement;
  try {
    placement = await resolvePlacement(
      tx,
      tenantId,
      date,
      row.departmentId,
      await sourceOf(tx, tenantId, current, date),
    );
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
    copyKey(copy.name, copy.postId) === copyKey(placement.source.name, placement.source.postId)
  );
}

/**
 * 提交 / 审批前复核（P2-06 同口径）：停用行的人员与待停用职位按当前依据重算，与已存生成行比较；
 * 人员集合或停用职位集合变了、或某一行的职位落点不再成立（按该行实际目标逐行重判，P2-4）即 409，提示在停用行重新生成。
 * 整支含编制 / 兼职是另一种 409（NOT_AVAILABLE），照原样抛出而不是折成“依据已变”（P2-8）。
 * 带“转移到”的停用行没有生成行也算依据已变（整支原本有人 / 有职位）。
 */
export async function deactivationBasisIssues(tx: Tx, world: ItemWorld, item: OrgItem): Promise<ItemIssue[]> {
  if (!generatesTransfers(item)) return [];
  const rows = world.transfers.filter(
    (row) => row.generatedByItemId === item.id && row.generatedReason === DEACTIVATION_TRANSFER,
  );
  const stored = world.positions.filter((row) => row.generatedByItemId === item.id);
  let holds: boolean;
  try {
    const current = await plan(tx, world, item, async () => undefined);
    const people = new Set(rows.map((row) => row.employeeId));
    const disabled = new Set(stored.filter((row) => row.adjustType === 3).map((row) => row.targetPositionId));
    holds =
      current.people.length === people.size &&
      current.people.every((person) => people.has(person.employeeId)) &&
      current.positions.length === disabled.size &&
      current.positions.every((info) => disabled.has(info.id));
    const copies = stored.filter((row) => row.adjustType === 4);
    for (const row of holds ? rows : []) {
      holds = await placementHolds(tx, world.tenantId, world.view.effectiveDate, row, copies);
      if (!holds) break;
    }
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
  return placement.kind === 'match'
    ? { draft: { ...none, positionId: placement.positionId }, copy: null }
    : { draft: none, copy: { source: placement.source } };
}

/** 分批改目标落在“复制”时：复用同来源行已生成的同目标同名复制行，没有就新建一条（授权、审计同生成时）。 */
export async function ensureCopyRow(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  row: TransferItem,
  draft: TransferContent,
  need: CopyNeed,
): Promise<PositionRow> {
  const key = copyKey(need.source.name, need.source.postId);
  const found = world.positions.find(
    (entry) =>
      entry.generatedByItemId === row.generatedByItemId &&
      entry.adjustType === 4 &&
      entry.orgId === (draft.departmentId ?? null) &&
      entry.orgItemId === (draft.departmentItemId ?? null) &&
      copyKey(entry.name, entry.postId) === key,
  );
  if (found) return found;
  const lead = world.items.find((item) => item.id === row.generatedByItemId)!;
  const target = { orgId: draft.departmentId ?? null, orgItemId: draft.departmentItemId ?? null };
  const seq = world.positions.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1;
  const after = copyPosition(ctx, world.view, lead, need.source, target, seq);
  const change: PositionChange = { before: null, after };
  await assertPositionRows(tx, world, world.positions, [], 1, new Set());
  await gate.authorizePositions(tx, world.view, [change]);
  await persistPosition(tx, ctx, world.view, change);
  return after;
}

/** 分批改目标后，不再被任何调动行引用的生成复制行随之删除（否则会白复制一个职位）。 */
export async function pruneCopies(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  leadId: string,
  transfers: readonly TransferItem[],
  positions: readonly PositionRow[],
): Promise<void> {
  const used = new Set(transfers.map((row) => row.positionItemId));
  const orphans = positions
    .filter((row) => row.generatedByItemId === leadId && row.adjustType === 4 && !used.has(row.id))
    .map((before): PositionChange => ({ before, after: null }));
  if (!orphans.length) return;
  await gate.authorizePositions(tx, world.view, orphans);
  for (const change of orphans) await persistPosition(tx, ctx, world.view, change);
}
