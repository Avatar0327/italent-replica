import { sql, type Tx } from '@italent/db';
import { loadJobObject } from '../job/read-model.js';
import { rowsOf } from '../employment/record-store.js';
import type { EmploymentContext, PresetFields } from '../employment/types.js';
import type { PositionApplicability } from '../employment/field-origin-store.js';

export const POSITION_FIELD = 'preset:positionId';

/** DEC-232 / F-036 §5.4：只判生效日可用的职位。缺失引用仍由原引用校验处理。 */
export function employeePositionApplicability(
  tx: Tx,
  ctx: Pick<EmploymentContext, 'tenantId'>,
  date: string,
): PositionApplicability {
  const departments = new Map<string, string | undefined>();
  return async (value, { fields, deferredFieldCodes }) => {
    if (typeof value !== 'string') return true;
    if (deferredFieldCodes.includes('preset:departmentId')) return undefined;
    if (!departments.has(value)) {
      const position = await loadJobObject(tx, ctx.tenantId, 'positions', value, date);
      departments.set(value, typeof position?.orgId === 'string' ? position.orgId : undefined);
    }
    const belongsTo = departments.get(value);
    return belongsTo === undefined || belongsTo === fields.departmentId;
  };
}

/** 审批、调度和 HR 修改沿用单据的发起类型，不以当前操作者的身份推断。 */
export async function isEmployeeTransfer(tx: Tx, ctx: Pick<EmploymentContext, 'tenantId'>, id: string) {
  return (
    rowsOf(
      await tx.execute(sql`
      SELECT 1 FROM transfer_requests
      WHERE tenant_id = ${ctx.tenantId} AND business_id = ${id}::uuid AND initiator = 'employee'
    `),
    ).length > 0
  );
}

/** 容量等保存前检查用预计落地值。延迟策略仍留在载荷里，等实际落地再登记解析。 */
export async function employeePositionForChecks(fields: PresetFields, applies?: PositionApplicability) {
  if ((await applies?.(fields.positionId, { fields, deferredFieldCodes: [] })) === false)
    return { ...fields, positionId: null };
  return fields;
}
