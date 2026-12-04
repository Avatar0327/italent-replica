/**
 * 非空部门停用转移生成（R2-T08 §8.4，DEC-1082，BE-11d2）。
 * 停用行选了“转移到”目标部门时，在写组织明细的同一事务里为整支在职人员生成调动行、为整支启用中的职位生成停用行：
 *  - 调动行：部门取目标部门，类型取预置“跨部门调动”、表单取该类型默认表单，职务 / 职级 / 直线经理保持现值；
 *  - 职位引用：人员原职位须在目标部门里恰有 1 个同名同职务的启用职位（DEC-1082①），不复制；没有、同名异职务、
 *    多个同名同职务一律整单 409，响应体不带任何候选明细；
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

/** 不披露候选：消息与细节都不带职位 ID / 名称 / 人数。 */
const unmatched = () =>
  new AppError('CONFLICT', '目标部门没有与原职位唯一匹配的同名同职务职位', {
    reason: 'ORG_ADJUSTMENT_TRANSFER_POSITION_UNMATCHED',
  });
const notAvailable = () =>
  new AppError('CONFLICT', '整支含编制或兼职记录的停用转移暂不开放', {
    reason: 'ORG_ADJUSTMENT_TRANSFER_NOT_AVAILABLE',
  });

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
  readonly postId: string;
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

interface Source {
  readonly name: string;
  readonly postId: string | null;
}

/** 目标部门里与原职位同名同职务的启用职位恰有 1 个才算匹配（DEC-1082①）。 */
function matchOne(targets: readonly PositionInfo[], source: Source | undefined): string {
  const found = source ? targets.filter((p) => p.name === source.name && p.postId === source.postId) : [];
  if (found.length !== 1) throw unmatched();
  return found[0]!.id;
}

async function sourceOf(tx: Tx, tenantId: string, positionId: string, date: string): Promise<Source | undefined> {
  const record = await loadJobObject(tx, tenantId, 'positions', positionId, date, true);
  return record ? { name: record.name, postId: (record.postId as string | undefined) ?? null } : undefined;
}

interface Person {
  readonly employeeId: string;
  readonly fields: PresetFields;
}

interface Plan {
  readonly people: readonly (Person & { readonly positionId: string | null })[];
  readonly positions: readonly PositionInfo[];
}

/**
 * 算出整支的人员、匹配后的职位和待停用职位，不写库。`reach` 在人员收集后、匹配之前被调用，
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
  if (positions.length > POSITION_LIMIT)
    throw new AppError('PAYLOAD_TOO_LARGE', `职位明细最多 ${POSITION_LIMIT} 条`, {
      reason: 'ORG_ADJUSTMENT_LIMIT_EXCEEDED',
    });
  const targets = item.transferToOrgId ? await enabledPositionsIn(tx, tenantId, [item.transferToOrgId], date) : [];
  const resolved = new Map<string, string>();
  const people = [];
  for (const { id } of found) {
    const record = await findCurrentRecord(tx, tenantId, id, date);
    if (!record?.fields.departmentId)
      throw invalid('employeeId', '员工在生效日没有现行任职或所属部门，不能生成调动明细');
    const current = record.fields.positionId ?? null;
    if (current && !resolved.has(current)) {
      // 目标是本单新增组织时没有任何现成职位可匹配
      resolved.set(current, matchOne(targets, await sourceOf(tx, tenantId, current, date)));
    }
    people.push({ employeeId: id, fields: record.fields, positionId: current ? resolved.get(current)! : null });
  }
  return { people, positions };
}

async function transferType(tx: Tx, tenantId: string, date: string) {
  const type = (await readTransferCatalog(tx, tenantId, date)).types.find((entry) => entry.code === TRANSFER_TYPE);
  if (type) return type;
  throw new AppError('VALIDATION_FAILED', '预置调动类型“跨部门调动”已停用，请先启用后再生成停用转移明细', {
    reason: 'ORG_ADJUSTMENT_DEACTIVATION_TRANSFER_TYPE_DISABLED',
  });
}

const stopPosition = (ctx: WriteContext, view: AdjustmentView, lead: OrgItem, info: PositionInfo, seq: number) =>
  ({
    id: randomUUID(),
    tenantId: ctx.tenantId,
    adjustmentId: view.id,
    adjustType: 3,
    seq,
    targetPositionId: info.id,
    sourcePositionId: null,
    baseVersionId: info.versionId,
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
  }) satisfies PositionRow;

/** 删掉一个停用行生成的人员调动行（可选）与职位停用行；返回被删的行。 */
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

async function generate(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  item: OrgItem,
  kept: readonly TransferItem[],
): Promise<GeneratedBasis> {
  const generated = gate.generated();
  const { people, positions } = await plan(tx, world, item, async (ids) => {
    for (const id of ids) await generated.reach(tx, id);
  });
  const view = world.view;
  const type = await transferType(tx, ctx.tenantId, view.effectiveDate);
  assertTransferLimit(kept.length + people.length);
  const taken = new Set(kept.map((row) => row.employeeId));
  const clash = people.find((person) => taken.has(person.employeeId));
  if (clash) throw duplicate(clash.employeeId);
  const prepared = [];
  for (const person of people) {
    const draft: TransferContent = {
      ...EMPTY,
      departmentId: item.transferToOrgId,
      departmentItemId: item.transferToItemId,
      positionId: person.positionId,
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
  const last = world.positions.reduce((max, row) => Math.max(max, row.seq), 0);
  const changes = positions.map((info, index): PositionChange => ({
    before: null,
    after: stopPosition(ctx, view, item, info, last + index + 1),
  }));
  await gate.authorizePositions(tx, view, changes);
  for (const change of changes) await persistPosition(tx, ctx, view, change);
  return { removed: [], created, positions: changes };
}

/**
 * 停用行写入 / 删除后同步生成行：`world.items` 须是改后的明细；`done` 是 `syncHeadRows` 已删 / 已建的调动行
 * （它按来源行外键先删过一遍），这里在其基础上再删本停用行的职位停用行，并按当前选项重新生成。
 * 删除时 `after` 为 null，职位停用行必须在删组织行前删掉（外键）。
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

const keyOf = (employeeId: string) => employeeId;

/**
 * 提交 / 审批前复核（P2-06 同口径）：停用行的人员与待停用职位按当前依据重算，与已存生成行比较；
 * 人员集合或停用职位集合变了（或匹配已失败）即 409，提示在停用行重新生成。分批改过目标的行只比人员集合。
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
    const people = new Set(rows.map((row) => keyOf(row.employeeId)));
    const disabled = new Set(stored.map((row) => row.targetPositionId));
    holds =
      current.people.length === people.size &&
      current.people.every((person) => people.has(keyOf(person.employeeId))) &&
      current.positions.length === disabled.size &&
      current.positions.every((info) => disabled.has(info.id));
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    holds = false;
  }
  if (holds) return [];
  const where = rows.length
    ? rows.map((row) => ({ section: 'transfer' as const, itemId: row.id }))
    : [{ section: 'org' as const, itemId: item.id }];
  return where.map((entry) => ({ ...entry, reason: BASELINE_CHANGED, message: STALE }));
}

/** 改目标后该人的职位引用只按新部门重算：原职位须在新部门恰有 1 个同名同职务的启用职位，否则 409 且不披露候选。 */
export async function retargetPosition(
  tx: Tx,
  world: ItemWorld,
  row: TransferItem,
  draft: TransferContent,
): Promise<TransferContent> {
  const { tenantId, view } = world;
  const record = await findCurrentRecord(tx, tenantId, row.employeeId, view.effectiveDate);
  const current = record?.fields.positionId ?? null;
  if (!current) return { ...draft, positionId: null };
  if (!draft.departmentId) throw unmatched();
  const targets = await enabledPositionsIn(tx, tenantId, [draft.departmentId], view.effectiveDate);
  const source = await sourceOf(tx, tenantId, current, view.effectiveDate);
  return { ...draft, positionId: matchOne(targets, source) };
}
