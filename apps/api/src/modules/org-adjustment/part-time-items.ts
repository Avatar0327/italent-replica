/**
 * R2-T08 §2.3 / §2.5 / §8.4 / §8.5 兼职明细（BE-11e2-1b）：新增 1 / 结束 2 / 转移 3 的载荷、行构造、结束日与原兼职基线。
 * 转移 = 结束原兼职 + 新增（开始日 = 生效日），不原地改部门。只放纯函数与读库校验，路由 / 授权 / 整单校验随 1c、1d、2 接入。
 */
import { randomUUID } from 'node:crypto';
import { and, eq, orgAdjustmentPartTimeItems as table, sql, type Tx } from '@italent/db';
import { addDays, ORG_ADJUSTMENT_OBJECT_CODE, PART_TIME_KIND } from '@italent/domain';
import { z } from 'zod';
import { recordAudit } from '../../audit/record.js';
import type { CommandResult } from '../../commands.js';
import { AppError } from '../../errors.js';
import { auditActor } from '../../system-actor.js';
import {
  PART_TIME_DEPARTMENT,
  PART_TIME_END,
  PART_TIME_POSITION,
  PART_TIME_START,
  partTimeFrom,
  partTimeNotFound,
} from '../employment/part-time/read.js';
import { partTimeCurrentSql, partTimeEmptySql } from '../employment/part-time/span-sql.js';
import { rowsOf } from '../employment/record-store.js';
import { invalid } from '../org/validation.js';
import { getModuleViewableFieldsInTransaction } from '../permission/module-access.js';
import { trimError } from './envelope.js';
import { hiddenEnvelopeIds, ROW_NOT_FOUND } from './hidden-rows.js';
import { BASELINE_CHANGED } from './item-check.js';
import { loadWorld, type ItemWorld } from './item-tree.js';
import { bumpRevision } from './items-store.js';
import { assertPartTimeInRange, authorizePartTime } from './part-time-access.js';
import { checkPartTimePositions, type PositionScopes } from './part-time-positions.js';
import { positionDepartmentError } from './position-department.js';
import { editable, type AdjustmentView, type WriteContext } from './service.js';
import type { TransferAuthorityDeps } from './transfer-access.js';

const uuid = z.uuid().transform((value) => value.toLowerCase());
const refs = {
  departmentId: uuid.optional(),
  departmentItemId: uuid.optional(),
  positionId: uuid.nullable().optional(),
  positionItemId: uuid.nullable().optional(),
  endDate: z.iso.date().nullable().optional(),
};
export const partTimeAdd = z.strictObject({
  ...refs,
  operation: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  employeeId: uuid,
  partTimeRecordId: uuid.optional(),
});
export const partTimePatch = z.strictObject(refs).refine((input) => Object.keys(input).length > 0);
export type PartTimeItem = typeof table.$inferSelect;
export type PartTimeAdd = z.infer<typeof partTimeAdd>;
export type PartTimePatch = z.infer<typeof partTimePatch>;
/** 结束 / 转移行的建行基线：原兼职业务头 revision（§2.5）与开始日（结束日下限）。 */
export interface PartTimeBaseline {
  readonly revision: number;
  readonly startDate: string;
}
export interface PartTimeIssue {
  readonly section: 'partTime';
  readonly itemId: string;
  readonly reason: string;
  readonly message: string;
}

const LIMIT = 500;
const [ADD, END, MOVE] = [1, 2, 3]; // 新增 / 结束 / 转移（§2.3）

/** 1a 表 CHECK 的应用层对应，先 400 不靠库里 23514：原兼职、部门二选一（结束行不带）、职位至多一个、结束行只结束。 */
function assertShape(row: PartTimeItem) {
  if ((row.operation === ADD) !== !row.partTimeRecordId)
    throw invalid('partTimeRecordId', row.operation === ADD ? '新增兼职不能选择原兼职' : '请选择要结束或转移的兼职');
  const departments = Number(!!row.departmentId) + Number(!!row.departmentItemId);
  if (departments !== (row.operation === END ? 0 : 1))
    throw invalid(
      'departmentId',
      row.operation === END ? '结束兼职不能选择部门' : '请在已有部门与本单新增部门中选择一个',
    );
  if (row.positionId && row.positionItemId) throw invalid('positionId', '只能选择一个职位');
  if (row.operation === END && (row.positionId || row.positionItemId || row.createdRecordId))
    throw invalid('positionId', '结束兼职不能选择职位');
}

/**
 * DEC-1427：结束行可填 [开始日 − 1, 生效日 − 1]（= 开始日 − 1 即整段作废，同 partTimeCutoffEnd 空区间），缺省生效日 − 1
 * （OA-R13、AC-OA-08）；转移行固定生效日 − 1（新增段开始日 = 生效日，§8.4）；新增行可空，给了不得早于生效日。
 */
function withEndDate(row: PartTimeItem, effectiveDate: string, base: PartTimeBaseline | null): PartTimeItem {
  if (row.operation === ADD) {
    if (row.endDate !== null && row.endDate < effectiveDate) throw invalid('endDate', '结束日期不能早于生效日期');
    return row;
  }
  // 结束 / 转移行须先取得原兼职基线；缺了按原兼职不可用处理，不建无基线的行（库 CHECK 也不允许）
  if (!base) throw partTimeNotFound();
  const cutoff = addDays(effectiveDate, -1);
  const endDate = row.endDate ?? cutoff;
  if (row.operation === MOVE && endDate !== cutoff) throw invalid('endDate', '转移兼职的结束日期固定为生效日期前一天');
  if (endDate > cutoff || endDate < addDays(base.startDate, -1))
    throw invalid('endDate', '结束日期须在兼职开始日期前一天与生效日期前一天之间');
  return { ...row, endDate };
}

/** 部门 / 职位引用整组替换（给了其一，另一个清空）；改后重判形状与结束日。`base` = 结束 / 转移行原兼职的现读基线。 */
export function partTimePatchOf(
  row: PartTimeItem,
  patch: PartTimePatch,
  effectiveDate: string,
  base: PartTimeBaseline | null,
): PartTimeItem {
  const next = mergePartTime(row, patch);
  assertShape(next);
  return withEndDate(next, effectiveDate, base);
}

/** 只合并不校验：授权要先于使用基线与行内容校验（1c），按合并后的新值判。 */
export function mergePartTime(row: PartTimeItem, patch: PartTimePatch): PartTimeItem {
  const touched = (...keys: (keyof PartTimePatch)[]) => keys.some((key) => patch[key] !== undefined);
  return {
    ...row,
    ...(touched('departmentId', 'departmentItemId')
      ? { departmentId: patch.departmentId ?? null, departmentItemId: patch.departmentItemId ?? null }
      : {}),
    ...(touched('positionId', 'positionItemId')
      ? { positionId: patch.positionId ?? null, positionItemId: patch.positionItemId ?? null }
      : {}),
    ...(patch.endDate !== undefined ? { endDate: patch.endDate } : {}),
  };
}

/** DEC-1585①：建行和刷新都从判权的同一次读取提取原值，不再按记录 ID 回查。 */
export function partTimeOriginals(source?: PartTimeSource) {
  return {
    baseDepartmentId: source?.departmentId ?? null,
    basePositionId: source?.positionId ?? null,
    baseEndDate: source?.endDate ?? null,
  };
}

/** 新行：§5.3 上限 500（超限 413，`count` = 写入后的条数）；结束 / 转移行的基线由调用方从已授权的原兼职取得。 */
export function newPartTimeItem(
  tenantId: string,
  adjustment: { readonly id: string; readonly effectiveDate: string },
  rows: readonly Pick<PartTimeItem, 'seq'>[],
  input: PartTimeAdd,
  base: (PartTimeBaseline & { source?: PartTimeSource }) | null,
): PartTimeItem {
  if (rows.length >= LIMIT)
    throw new AppError('PAYLOAD_TOO_LARGE', `兼职明细最多 ${LIMIT} 条`, {
      reason: 'ORG_ADJUSTMENT_LIMIT_EXCEEDED',
      section: 'partTime',
      limit: LIMIT,
      count: rows.length + 1,
    });
  const row: PartTimeItem = {
    id: randomUUID(),
    tenantId,
    adjustmentId: adjustment.id,
    seq: (rows.at(-1)?.seq ?? 0) + 1,
    operation: input.operation,
    employeeId: input.employeeId,
    partTimeRecordId: input.partTimeRecordId ?? null,
    baseRecordRevision: input.operation === ADD ? null : (base?.revision ?? null), // §2.5 新增行无基线
    ...partTimeOriginals(input.operation === ADD ? undefined : base?.source),
    departmentId: null,
    departmentItemId: null,
    positionId: null,
    positionItemId: null,
    endDate: null,
    generatedByItemId: null,
    createdRecordId: null,
    execPhase: 0,
    executionResult: null,
    executionReason: null,
    executionMessage: null,
  };
  return partTimePatchOf(row, input, adjustment.effectiveDate, base);
}

export interface PartTimeSource {
  readonly id: string;
  readonly employeeId: string;
  readonly departmentId: string | null;
  readonly positionId: string | null;
  readonly endDate: string | null;
  readonly base: PartTimeBaseline | null;
}

/** DEC-1441②③：在同一条 SQL 中取当前部门、业务头和期限。旧侧仍要验范围，只有新侧要求生效日可选。 */
export async function readPartTimeSource(
  tx: Tx,
  tenantId: string,
  employeeId: string,
  recordId: string,
  date: string,
): Promise<PartTimeSource | undefined> {
  const source = (await partTimeSources(tx, tenantId, [recordId], date, employeeId)).get(recordId.toLowerCase());
  return source;
}

/** DEC-1601①：片 5 开放前，按本次生成或复核实际取到的整支记录判关口。 */
export function blocksDeactivation(parts: ReadonlyMap<string, PartTimeSource>) {
  return parts.size > 0;
}

export const sourceIds = (rows: readonly PartTimeItem[]) => rows.flatMap((row) => row.partTimeRecordId ?? []);

/** 同批取当前部门和基线，供可见性、改头与整单校验复用。 */
export async function partTimeSources(
  tx: Tx,
  tenantId: string,
  ids: readonly string[] | { orgIds: readonly string[] },
  date: string,
  employeeId?: string,
) {
  const sources = new Map<string, PartTimeSource>();
  // 停用按改后生效日取整支当前快照。保留未来段（base 为空），授权后统一拒绝；空区间和已结束段不计。
  const byOrg = 'orgIds' in ids;
  const keys = byOrg ? ids.orgIds : ids;
  if (!keys.length) return sources;
  const list = sql`${`{${keys.join(',')}}`}::uuid[]`;
  const where = byOrg
    ? sql`${PART_TIME_DEPARTMENT} = ANY(${list}) AND NOT ${partTimeEmptySql(PART_TIME_START, PART_TIME_END)}
          AND (${PART_TIME_END} IS NULL OR ${PART_TIME_END} >= ${date}::date)`
    : sql`r.id = ANY(${list})`;
  type Row = Omit<PartTimeSource, 'base'> & PartTimeBaseline & { selectable: boolean };
  const rows = rowsOf<Row>(
    await tx.execute(sql`
      SELECT r.id, r.employee_id AS "employeeId", ${PART_TIME_DEPARTMENT} AS "departmentId",
        ${PART_TIME_POSITION} AS "positionId", ${PART_TIME_END}::text AS "endDate",
        b.revision, r.start_date::text AS "startDate",
        (r.kind=${PART_TIME_KIND} AND ${partTimeCurrentSql(PART_TIME_START, PART_TIME_END, date)}) AS selectable
      ${partTimeFrom({ tenantId })}
      WHERE r.tenant_id=${tenantId} AND ${where}
        ${employeeId === undefined ? sql`` : sql`AND r.employee_id=${employeeId}::uuid`}
        AND r.service_type <> 'primary' ORDER BY r.id
    `),
  );
  for (const row of rows) {
    const { id, employeeId, departmentId, positionId, endDate } = row;
    const base = row.selectable ? { revision: Number(row.revision), startDate: row.startDate } : null;
    sources.set(id, { id, employeeId, departmentId, positionId, endDate, base });
  }
  return sources;
}

async function readBaseline(tx: Tx, tenantId: string, employeeId: string, recordId: string, date: string) {
  return (await readPartTimeSource(tx, tenantId, employeeId, recordId, date))?.base;
}

/** 结束 / 转移行的建行基线；不存在 / 不属该员工 / 非兼职 / 生效日不进行中统一 404，不区分原因（1c 范围外员工同一出口）。 */
export async function partTimeBaseline(
  tx: Tx,
  tenantId: string,
  employeeId: string,
  recordId: string,
  effectiveDate: string,
): Promise<PartTimeBaseline> {
  const base = await readBaseline(tx, tenantId, employeeId, recordId, effectiveDate);
  if (!base) throw partTimeNotFound();
  return base;
}

/** §2.5 提交 / 重提逐行重读：结束 / 转移行的原兼职已不满足建行口径或 revision 变了 → BASELINE_CHANGED；新增行无基线。 */
export async function partTimeBaselineIssues(
  tx: Tx,
  tenantId: string,
  effectiveDate: string,
  rows: readonly PartTimeItem[],
  sources?: ReadonlyMap<string, PartTimeSource>,
): Promise<PartTimeIssue[]> {
  const records = sources ?? (await partTimeSources(tx, tenantId, sourceIds(rows), effectiveDate));
  const issues: PartTimeIssue[] = [];
  for (const row of rows.filter((entry) => entry.operation !== ADD)) {
    const source = records.get(row.partTimeRecordId!);
    const base = source?.employeeId === row.employeeId ? source.base : null;
    if (base?.revision !== row.baseRecordRevision)
      issues.push({
        section: 'partTime',
        itemId: row.id,
        reason: BASELINE_CHANGED,
        message: '兼职记录在添加明细后已被修改，请重新添加',
      });
  }
  return issues;
}

export const loadPartTimes = (tx: Tx, tenantId: string, adjustmentId: string): Promise<PartTimeItem[]> =>
  tx
    .select()
    .from(table)
    .where(and(eq(table.tenantId, tenantId), eq(table.adjustmentId, adjustmentId)))
    .orderBy(table.seq);

export interface PartTimeRowChange {
  readonly before: PartTimeItem | null;
  readonly after: PartTimeItem | null;
}

/** 插 / 改 / 删一行并在同一事务记审计（写法同 persistEstablishment）。 */
export async function persistPartTime(
  tx: Tx,
  ctx: WriteContext,
  view: AdjustmentView,
  change: PartTimeRowChange,
  rebase = false,
) {
  const { before, after } = change;
  const row = after ?? before!;
  const predicate = and(eq(table.tenantId, ctx.tenantId), eq(table.adjustmentId, view.id), eq(table.id, row.id));
  if (!after) await tx.delete(table).where(predicate);
  else if (!before) await tx.insert(table).values(after);
  else {
    const { id: _id, tenantId: _tenant, adjustmentId: _adjustment, seq: _seq, ...content } = after;
    await tx.update(table).set(content).where(predicate);
  }
  const auditValues = (item: PartTimeItem | null) => {
    if (!item) return null;
    if (rebase) return { adjustmentId: item.adjustmentId, baseRecordRevision: item.baseRecordRevision };
    // 原值只经审批字段披露，明细审计保留业务变更和基线版本。
    const { baseDepartmentId: _dept, basePositionId: _position, baseEndDate: _end, ...values } = item;
    return values;
  };
  await recordAudit(tx, {
    tenantId: ctx.tenantId,
    actorUserId: auditActor(ctx.userId),
    action: rebase
      ? 'org-adjustment.rebase'
      : `org-adjustment.item.${before ? (after ? 'update' : 'delete') : 'create'}`,
    objectType: 'org-adjustment-item',
    objectId: row.id,
    commandId: ctx.commandId,
    before: auditValues(before),
    after: auditValues(after),
    scope: { orgId: view.approvalSubjectOrgId },
    occurredAt: ctx.now,
  });
}

export interface PartTimeApplied {
  readonly id: string;
  readonly itemId: string | null;
  readonly operation: 'add' | 'patch' | 'delete';
  readonly input: unknown;
}

/**
 * 兼职明细增删改（路由 22～24 随 1d 接入）：editable → 定位行 → 授权（范围外与不存在同形）→ 取已授权基线 → 行内容
 * → 同一记录至多一条结束 / 转移 → 本单引用 → 调整范围 → 落库 → revision。PATCH 只用现读开始日判边界，不刷新基线。
 */
export async function applyPartTimeItem(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: WriteContext,
  applied: PartTimeApplied,
  checkedPositions?: PositionScopes,
): Promise<CommandResult> {
  const { id, itemId, operation, input } = applied;
  const view = await editable(tx, ctx, id);
  const world = await loadWorld(tx, ctx.tenantId, view);
  const rows = world.partTimes;
  const before = operation === 'add' ? null : rows.find((row) => row.id === itemId);
  if (before === undefined) throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
  if (before?.generatedByItemId) {
    const hidden = await hiddenEnvelopeIds(tx, deps, ctx, id);
    if (hidden.has(before.id)) throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
    throw generatedPartTime();
  }
  const draft =
    operation === 'delete'
      ? null
      : before
        ? mergePartTime(before, input as PartTimePatch)
        : addSide(input as PartTimeAdd);
  const proposed = { before, after: draft };
  const positions = checkedPositions ?? (await checkPartTimePositions(tx, deps, ctx, view.effectiveDate, proposed));
  const { basis, source } = await authorizePartTime(tx, deps, ctx, view, proposed);
  const base = source?.base ? { ...source.base, source } : null;
  const after = !draft
    ? null
    : before
      ? partTimePatchOf(before, input as PartTimePatch, view.effectiveDate, base)
      : newPartTimeItem(ctx.tenantId, view, rows, input as PartTimeAdd, base);
  if (after) assertSingleEnd(rows, after);
  const change = { before, after };
  await assertPartTimeRefs(tx, deps, ctx, world, change);
  if (after) {
    assertPartTimeInRange(world, after, source?.departmentId ?? null);
    const error = await positionDepartmentError(tx, view.effectiveDate, 'partTime', after, world.positions);
    if (error) {
      const fields = await getModuleViewableFieldsInTransaction(deps, ctx, ORG_ADJUSTMENT_OBJECT_CODE, tx);
      throw trimError(error, fields);
    }
  }
  await persistPartTime(tx, ctx, view, change);
  const revision = await bumpRevision(tx, ctx, id);
  const body = { adjustmentId: id, revision, change, basis, ...(positions.length && { positions }) };
  return { status: operation === 'add' ? 201 : 200, body };
}

const addSide = (input: PartTimeAdd) => ({
  operation: input.operation,
  employeeId: input.employeeId,
  partTimeRecordId: input.partTimeRecordId ?? null,
  departmentId: input.departmentId ?? null,
  departmentItemId: input.departmentItemId ?? null,
  positionId: input.positionId ?? null,
  positionItemId: input.positionItemId ?? null,
  endDate: input.endDate ?? null,
});

/** DEC-1435 口径③：同一兼职记录在本单至多一条结束 / 转移行（应用层判，不加索引）。 */
export function assertSingleEnd(rows: readonly PartTimeItem[], row: PartTimeItem) {
  if (row.operation === ADD) return;
  const taken = rows.some(
    (other) => other.id !== row.id && other.operation !== ADD && other.partTimeRecordId === row.partTimeRecordId,
  );
  if (taken)
    throw new AppError('CONFLICT', '本单已有该兼职记录的结束或转移明细', {
      reason: 'ORG_ADJUSTMENT_ITEM_DUPLICATE',
      partTimeRecordId: row.partTimeRecordId,
    });
}

export const generatedPartTime = () =>
  new AppError('CONFLICT', '系统生成的兼职明细随停用行，不能单独修改、删除或刷新', {
    reason: 'ORG_ADJUSTMENT_ITEM_GENERATED',
  });

/**
 * 部门只能引用本单新增组织行、职位只能引用本单职位明细（照 assertOrgItemTarget，不靠 FK）。新侧不存在与两侧引用隐藏
 * 同一 404：旧侧引用的行因范围收缩隐藏后也不能改绑 / 删除（Sol r1 P2-3，可见性同读接口 hiddenEnvelopeIds）。
 */
async function assertPartTimeRefs(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: WriteContext,
  world: ItemWorld,
  { before, after }: PartTimeRowChange,
) {
  const refs = [before, after].flatMap((row) => (row ? [row.departmentItemId, row.positionItemId] : []));
  if (!refs.some(Boolean)) return;
  const hidden = await hiddenEnvelopeIds(tx, deps, ctx, world.view.id);
  if (refs.some((ref) => ref && hidden.has(ref))) throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
  assertPartTimeTargets(world, after);
}

/** 审批编辑的可见性随新旧候选分开判，不能从库里旧行推算。 */
export function assertPartTimeTargets(world: ItemWorld, after: PartTimeItem | null) {
  const item = after?.departmentItemId ? world.items.find((entry) => entry.id === after.departmentItemId) : null;
  const position = !after?.positionItemId || world.positions.some((entry) => entry.id === after.positionItemId);
  if (item === undefined || !position) throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
  if (item && item.adjustType !== 1) throw invalid('departmentItemId', '兼职部门只能引用本单新增的组织明细');
}
