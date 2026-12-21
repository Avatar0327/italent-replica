/**
 * R2-T08 §6.3 / §5.6 兼职明细（BE-11e2-1c）：写授权与调整范围。新旧两侧都判（删除 = 新值为空）；任职范围先于读基线，
 * 范围外员工 / 原兼职与“不存在”同一回执（新增行同员工不存在，结束 / 转移行同 partTimeNotFound）。口径见 DEC-1435。
 */
import type { Tx } from '@italent/db';
import { isInAdjustmentRange, ORG_ADJUSTMENT_OBJECT_CODE, PART_TIME_BUTTONS } from '@italent/domain';
import { AppError } from '../../errors.js';
import type { TenantContext } from '../../tenant-context.js';
import {
  EMPLOYMENT_OBJECT,
  requireEmployeeInScope,
  requireEmploymentWrite,
  requireScopedEmploymentObject,
} from '../employment/context.js';
import { partTimeNotFound } from '../employment/part-time/read.js';
import { readPartTimeRecords } from '../employment/part-time/store.js';
import { requirePartTimeRecordScope } from '../employment/part-time/validation.js';
import { readEmploymentEmployee } from '../employment/record-store.js';
import type { EmploymentContext } from '../employment/types.js';
import { authorizeInTransaction } from '../permission/module-access.js';
import { requireObjectWrite } from '../permission/object-write.js';
import { authorizeItem, type ItemAuthorization } from './access.js';
import { itemRef, orgRef, OUT_OF_RANGE, rangeNodes, type ItemWorld } from './item-tree.js';
import { judgedWrite, type JudgedBasis, type JudgedWrite } from './judged-basis.js';
import type { PartTimeItem } from './part-time-items.js';
import type { AdjustmentView } from './service.js';
import { employment, type TransferAuthorityDeps } from './transfer-access.js';

const OBJECT = ORG_ADJUSTMENT_OBJECT_CODE;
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
export interface PartTimeChange {
  readonly before: Side | null;
  readonly after: Side | null;
}

const employeeMissing = () => new AppError('NOT_FOUND', '员工不存在'); // 同 readEmploymentEmployee
const rethrowMissing = (error: unknown, missing: () => AppError) => {
  throw error instanceof AppError && error.code === 'NOT_FOUND' ? missing() : error;
};

/** ① 行按钮 + 主体组织 + 已有目标部门在组织对象范围 → ② 字段写权 → ③ 任职范围 → ④ 兼职按钮与字段权（逐侧）。 */
export async function authorizePartTime(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: Pick<AdjustmentView, 'approvalSubjectOrgId' | 'effectiveDate'>,
  change: PartTimeChange,
  button?: ItemAuthorization['button'],
): Promise<JudgedBasis> {
  const sides = [change.before, change.after].filter((side) => side !== null);
  const anchors = sides.map((side) => side.departmentId).filter((id) => id !== null);
  await authorizeItem(tx, deps, ctx, { button, subjectOrgId: view.approvalSubjectOrgId, orgIds: anchors });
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
  const emp = await employment(tx, { deps, base: ctx, actor: 'applicant' });
  const writes = [judgedWrite(OBJECT, 'update', fields)];
  for (const side of sides) writes.push(...(await authorizeSide(tx, emp, view.effectiveDate, side)));
  return { objectCode: OBJECT, ...(button ? { button } : {}), anchors: [...new Set(anchors)], writes };
}

const differs = (before: Side, after: Side, column: string) =>
  before[column as keyof Side] !== after[column as keyof Side];

async function authorizeSide(tx: Tx, emp: EmploymentContext, effectiveDate: string, side: Side) {
  if (side.operation === ADD) {
    await readEmploymentEmployee(tx, emp, side.employeeId);
    await requireEmployeeInScope(tx, emp, side.employeeId).catch((error) => rethrowMissing(error, employeeMissing));
  } else if (side.partTimeRecordId) {
    const [record] = await readPartTimeRecords(tx, emp, [side.partTimeRecordId]);
    if (record?.employeeId !== side.employeeId) throw partTimeNotFound();
    await requireEmployeeInScope(tx, emp, side.employeeId).catch((error) => rethrowMissing(error, partTimeNotFound));
    await requirePartTimeRecordScope(tx, emp, record, record.departmentId);
  }
  if (side.departmentId) await requireScopedEmploymentObject(tx, emp, side.employeeId, side.departmentId);
  const writes: JudgedWrite[] = [];
  if (side.operation !== END) {
    // 新增 / 转移的新段 = 任职 create（开始日 = 生效日，按 effectiveDate 判，§7.2）
    const created = {
      effectiveDate,
      ...(side.operation === ADD && side.endDate ? { endDate: side.endDate } : {}),
      departmentId: side.departmentId ?? side.departmentItemId,
      ...(side.positionId || side.positionItemId ? { positionId: side.positionId ?? side.positionItemId } : {}),
    };
    await requireEmploymentWrite(emp, 'create', created, PART_TIME_BUTTONS.direct);
    writes.push(judgedWrite(EMPLOYMENT_OBJECT, 'create', created));
  }
  if (side.operation !== ADD) {
    await requireEmploymentWrite(emp, 'update', { endDate: side.endDate }, PART_TIME_BUTTONS.edit);
    writes.push(judgedWrite(EMPLOYMENT_OBJECT, 'update', { endDate: side.endDate }));
  }
  return writes;
}

/** 口径②：新增 / 转移行目标部门、结束 / 转移行原兼职所在部门都须在调整范围内；本单新增组织按行 ID 判（照 transferMiss）。 */
export function assertPartTimeInRange(world: ItemWorld, row: Side, sourceDepartmentId: string | null) {
  const nodes = rangeNodes(world, world.items);
  const target = row.departmentId
    ? orgRef(row.departmentId)
    : row.departmentItemId
      ? itemRef(row.departmentItemId)
      : null;
  const refs = [sourceDepartmentId ? orgRef(sourceDepartmentId) : null, target].filter((ref) => ref !== null);
  const miss = refs.find((ref) => !isInAdjustmentRange(ref, world.view.adjustmentRange, nodes))?.id;
  if (miss)
    throw new AppError('VALIDATION_FAILED', '组织不在本单调整范围内', {
      reason: OUT_OF_RANGE,
      section: 'partTime',
      orgId: miss,
      field: 'partTimeItems.departmentId',
    });
}
