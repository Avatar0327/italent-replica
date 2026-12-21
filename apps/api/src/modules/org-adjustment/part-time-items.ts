/**
 * R2-T08 §2.3 / §2.5 / §8.4 / §8.5 兼职明细（BE-11e2-1b）：新增 1 / 结束 2 / 转移 3 的载荷、行构造、结束日与原兼职基线。
 * 转移 = 结束原兼职 + 新增（开始日 = 生效日），不原地改部门。只放纯函数与读库校验，路由 / 授权 / 整单校验随 1c、1d、2 接入。
 */
import { randomUUID } from 'node:crypto';
import { sql, type orgAdjustmentPartTimeItems, type Tx } from '@italent/db';
import { addDays, PART_TIME_KIND } from '@italent/domain';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import { PART_TIME_END, PART_TIME_START, partTimeFrom, partTimeNotFound } from '../employment/part-time/read.js';
import { partTimeCurrentSql } from '../employment/part-time/span-sql.js';
import { rowsOf } from '../employment/record-store.js';
import { invalid } from '../org/validation.js';
import { BASELINE_CHANGED } from './item-check.js';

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
export type PartTimeItem = typeof orgAdjustmentPartTimeItems.$inferSelect;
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
  // 结束 / 转移行须先经 partTimeBaseline 取得原兼职；缺了按原兼职不可用处理，不建无基线的行（库 CHECK 也不允许）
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
  const touched = (...keys: (keyof PartTimePatch)[]) => keys.some((key) => patch[key] !== undefined);
  const next: PartTimeItem = {
    ...row,
    ...(touched('departmentId', 'departmentItemId')
      ? { departmentId: patch.departmentId ?? null, departmentItemId: patch.departmentItemId ?? null }
      : {}),
    ...(touched('positionId', 'positionItemId')
      ? { positionId: patch.positionId ?? null, positionItemId: patch.positionItemId ?? null }
      : {}),
    ...(patch.endDate !== undefined ? { endDate: patch.endDate } : {}),
  };
  assertShape(next);
  return withEndDate(next, effectiveDate, base);
}

/** 新行：§5.3 上限 500（超限 413，`count` = 写入后的条数）；结束 / 转移行的基线由调用方先经 partTimeBaseline 取得。 */
export function newPartTimeItem(
  tenantId: string,
  adjustment: { readonly id: string; readonly effectiveDate: string },
  rows: readonly Pick<PartTimeItem, 'seq'>[],
  input: PartTimeAdd,
  base: PartTimeBaseline | null,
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

/** 属于该员工、非主职、kind 为兼职、生效日进行中（transfer-port `exists` 同一口径，按生效日判）；否则 undefined。 */
async function readBaseline(tx: Tx, tenantId: string, employeeId: string, recordId: string, date: string) {
  const [row] = rowsOf<{ revision: number; startDate: string }>(
    await tx.execute(sql`
      SELECT b.revision, r.start_date::text AS "startDate" ${partTimeFrom({ tenantId })}
      WHERE r.tenant_id=${tenantId} AND r.id=${recordId}::uuid AND r.employee_id=${employeeId}::uuid
        AND r.service_type <> 'primary' AND r.kind=${PART_TIME_KIND}
        AND ${partTimeCurrentSql(PART_TIME_START, PART_TIME_END, date)}
    `),
  );
  return row && { revision: Number(row.revision), startDate: row.startDate };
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
): Promise<PartTimeIssue[]> {
  const issues: PartTimeIssue[] = [];
  for (const row of rows.filter((entry) => entry.operation !== ADD)) {
    const base = await readBaseline(tx, tenantId, row.employeeId, row.partTimeRecordId!, effectiveDate);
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
