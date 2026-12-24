/**
 * R2-T08 §6.3 / §5.6 兼职明细（BE-11e2-1c）：写授权与调整范围。新旧两侧都判（删除 = 新值为空）；任职范围先于使用基线，
 * 范围外员工 / 原兼职与“不存在”同一回执（新增行同员工不存在，结束 / 转移行同 partTimeNotFound）。口径见 DEC-1435。
 */
import { isDeepStrictEqual } from 'node:util';
import type { Tx } from '@italent/db';
import { isInAdjustmentRange, ORG_ADJUSTMENT_OBJECT_CODE, PART_TIME_BUTTONS } from '@italent/domain';
import { AppError } from '../../errors.js';
import type { TenantContext } from '../../tenant-context.js';
import {
  EMPLOYMENT_OBJECT,
  requireEmployeeInScope,
  requireEmploymentWrite,
  requireScopedEmploymentObject,
  updateContextInTransaction,
} from '../employment/context.js';
import { partTimeNotFound } from '../employment/part-time/read.js';
import { requirePartTimeRecordScope } from '../employment/part-time/validation.js';
import { readEmploymentEmployee } from '../employment/record-store.js';
import type { EmploymentContext } from '../employment/types.js';
import { authorizeInTransaction } from '../permission/module-access.js';
import { requireObjectWrite } from '../permission/object-write.js';
import { authorizeItem, HEAD_BUTTONS } from './access.js';
import { itemRef, orgRef, OUT_OF_RANGE, rangeNodes, type ItemWorld } from './item-tree.js';
import { judgedWrite, type JudgedBasis, type JudgedWrite } from './judged-basis.js';
import { readPartTimeSource, type PartTimeItem, type PartTimeSource } from './part-time-items.js';
import type { AdjustmentView } from './service.js';
import { employment, type TransferAuthorityDeps } from './transfer-access.js';

const OBJECT = ORG_ADJUSTMENT_OBJECT_CODE;
/** 增删改都是改单：服务自绑编辑按钮，不由调用方省略或替换（Sol r1 P2-2）。 */
const BUTTON = [OBJECT, ...HEAD_BUTTONS.update] as const;
const ADD = 1;
const END = 2;
/** 行列 → OrganizationApproval 字段 `partTimeItems.*`（本单新增部门 / 职位与已有的同一字段）。 */
const COLUMN_FIELD = {
  operation: 'operation',
  employeeId: 'employeeId',
  partTimeRecordId: 'partTimeRecordId',
  departmentId: 'departmentId',
  departmentItemId: 'departmentId',
  positionId: 'positionId',
  positionItemId: 'positionId',
  endDate: 'endDate',
} as const;
type Side = Pick<PartTimeItem, keyof typeof COLUMN_FIELD>;
export const completePartTimeSide = (row: Side) => Object.keys(COLUMN_FIELD).every((key) => Object.hasOwn(row, key));

export interface PartTimeChange {
  readonly before: Side | null;
  readonly after: Side | null;
}

const employeeMissing = () => new AppError('NOT_FOUND', '员工不存在'); // 同 readEmploymentEmployee
const rethrowMissing = (error: unknown, missing: () => AppError) => {
  throw error instanceof AppError && error.code === 'NOT_FOUND' ? missing() : error;
};

/** ① 行按钮 + 主体组织 + 已有目标部门在组织对象范围 → ② 字段写权 → ③ 两侧任职范围 / 存在（404）→ ④ 逐侧兼职按钮与字段权（403）。 */
export async function authorizePartTime(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: Pick<AdjustmentView, 'approvalSubjectOrgId' | 'effectiveDate'>,
  change: PartTimeChange,
  // DEC-1487：仅提交及其重放将原记录的可选性留给整单基线校验。
  { priorDepartment, submission }: { priorDepartment?: string | null; submission?: boolean } = {},
  preflight?: { scope: EmploymentContext['scope']; check: (emp: EmploymentContext) => Promise<void> },
) {
  const sides = [change.before, change.after].filter((side) => side !== null);
  const anchors = sides.map((side) => side.departmentId).filter((id) => id !== null);
  await authorizeItem(tx, deps, ctx, { button: BUTTON, subjectOrgId: view.approvalSubjectOrgId, orgIds: anchors });
  const fields = Object.fromEntries(
    Object.entries(COLUMN_FIELD)
      .filter(([column]) => !change.before || !change.after || differs(change.before, change.after, column))
      .map(([, field]) => [`partTimeItems.${field}`, true]),
  );
  await requireObjectWrite(authorizeInTransaction(deps.authorize, tx), ctx, {
    objectCode: OBJECT,
    operation: 'update',
    payload: fields,
  });
  // 任职写权按操作判：只有结束时是 update 上下文（不要求任职 create），新增 / 转移才判 create（Sol r1 P2-1）
  const emp = sides.every((side) => side.operation === END)
    ? await updateContextInTransaction(tx, deps, ctx)
    : await employment(tx, { deps, base: ctx, actor: 'applicant' });
  const writes = [judgedWrite(OBJECT, 'update', fields)];
  // PATCH 不能改员工、操作或原兼职 ID。两侧验权和写入共用一次读取，避免 READ COMMITTED 下混入未授权的新版本。
  const row = change.after ?? change.before;
  const source =
    row && row.operation !== ADD && row.partTimeRecordId
      ? await readPartTimeSource(tx, emp.tenantId, row.employeeId, row.partTimeRecordId, view.effectiveDate)
      : undefined;
  // 正式授权统一用预检范围。若期间范围变化，先按新范围复核整单，避免早一行的按钮拒绝掩盖撤权。
  if (preflight && !isDeepStrictEqual(preflight.scope, emp.scope)) await preflight.check(emp);
  const scoped = preflight ? { ...emp, scope: preflight.scope } : emp;
  if (source && priorDepartment && priorDepartment !== source.departmentId)
    await requirePartTimeRecordScope(tx, scoped, source, priorDepartment);
  const buttons: string[] = [];
  const grants = [];
  const current = submission ? null : change.after;
  for (const side of sides)
    grants.push(await authorizeSide(tx, scoped, view.effectiveDate, side, side === current, source));
  for (const grant of grants) await grant(writes, buttons);
  const basis: JudgedBasis = { objectCode: OBJECT, button: BUTTON, anchors: [...new Set(anchors)], writes };
  return { basis, source, buttons };
}

const differs = (before: Side, after: Side, column: string) =>
  before[column as keyof Side] !== after[column as keyof Side];

export async function authorizeSide(
  tx: Tx,
  emp: EmploymentContext,
  effectiveDate: string,
  side: Side,
  current: boolean,
  source: PartTimeSource | undefined,
) {
  if (side.operation === ADD) {
    await readEmploymentEmployee(tx, emp, side.employeeId);
    await requireEmployeeInScope(tx, emp, side.employeeId).catch((error) => rethrowMissing(error, employeeMissing));
  } else if (side.partTimeRecordId) {
    if (source?.id !== side.partTimeRecordId || source.employeeId !== side.employeeId) throw partTimeNotFound();
    await requireEmployeeInScope(tx, emp, side.employeeId).catch((error) => rethrowMissing(error, partTimeNotFound));
    await requirePartTimeRecordScope(tx, emp, source, source.departmentId);
    // 新侧不可选记录（生效日已结束）与不存在同一 404，与两侧范围都先于任一侧兼职按钮 403（Sol P2-4、r3）
    if (current && !source.base) throw partTimeNotFound();
  }
  if (side.departmentId) await requireScopedEmploymentObject(tx, emp, side.employeeId, side.departmentId);
  return async (writes: JudgedWrite[], buttons: string[]) => {
    if (side.operation !== END) {
      // 新增 / 转移的新段 = 任职 create（开始日 = 生效日，按 effectiveDate 判，§7.2）
      const created = {
        effectiveDate,
        ...(side.operation === ADD && side.endDate ? { endDate: side.endDate } : {}),
        departmentId: side.departmentId ?? side.departmentItemId,
        ...(side.positionId || side.positionItemId ? { positionId: side.positionId ?? side.positionItemId } : {}),
      };
      await requireEmploymentWrite(emp, 'create', created, PART_TIME_BUTTONS.direct);
      buttons.push(PART_TIME_BUTTONS.direct);
      writes.push(judgedWrite(EMPLOYMENT_OBJECT, 'create', created));
    }
    if (side.operation !== ADD) {
      await requireEmploymentWrite(emp, 'update', { endDate: side.endDate }, PART_TIME_BUTTONS.edit);
      buttons.push(PART_TIME_BUTTONS.edit);
      writes.push(judgedWrite(EMPLOYMENT_OBJECT, 'update', { endDate: side.endDate }));
    }
  };
}

/** 口径②：新增 / 转移行目标部门、结束 / 转移行原兼职所在部门都须在调整范围内；本单新增组织按行 ID 判（照 transferMiss）。 */
function partTimeRefs(row: Side, sourceDepartmentId: string | null) {
  const target = row.departmentId
    ? orgRef(row.departmentId)
    : row.departmentItemId
      ? itemRef(row.departmentItemId)
      : null;
  return [sourceDepartmentId ? orgRef(sourceDepartmentId) : null, target].filter((ref) => ref !== null);
}

export function partTimeMisses(
  world: ItemWorld,
  rows: readonly PartTimeItem[],
  sourceOf: (row: PartTimeItem) => string | null,
) {
  const nodes = rangeNodes(world, world.items);
  return rows.flatMap((row) => {
    const source = sourceOf(row);
    const refs = partTimeRefs(row, source);
    const miss = refs.find((ref) => !isInAdjustmentRange(ref, world.view.adjustmentRange, nodes))?.id;
    if (!miss) return [];
    return [
      {
        reason: OUT_OF_RANGE,
        section: 'partTime' as const,
        itemId: row.id,
        // 折叠时原兼职可能已换部门，整单问题不能携带先前读到的原部门。
        ...(miss !== source && { orgId: miss }),
        field: 'partTimeItems.departmentId',
        message: '组织不在本单调整范围内',
      },
    ];
  });
}

export function assertPartTimeInRange(world: ItemWorld, row: PartTimeItem, sourceDepartmentId: string | null) {
  const [miss] = partTimeMisses(world, [row], () => sourceDepartmentId);
  if (!miss) return;
  const { itemId: _id, message, ...details } = miss;
  throw new AppError('VALIDATION_FAILED', message, { ...details, orgId: details.orgId ?? sourceDepartmentId });
}
