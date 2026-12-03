import type { Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { AppError } from '../../errors.js';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import type { EmploymentDepartmentDisable } from '../org/employment-validity.js';
import {
  authorizeInTransaction,
  getModuleViewableFieldsInTransaction,
  resolveModuleScopeInTransaction,
  scopeAllows,
} from '../permission/module-access.js';
import { creatorOf, hasCreatorScope } from '../permission/scope-audit.js';
import type { EmploymentContext } from './types.js';

const ORGANIZATION = MODULE_OBJECTS.organization.code;
export const DEPARTMENT_DISABLED_REASON = 'EMPLOYMENT_DEPARTMENT_DISABLED';

/** F-612 / F-616：组织名称只能按操作人的组织详情查看权、字段权及数据范围进入错误信封。 */
export async function canShowDepartmentName(
  tx: Tx,
  ctx: EmploymentContext,
  departmentId: string,
  alsoRequired: readonly string[] = [],
): Promise<boolean> {
  // 定时生效的系统主体保留原审计诊断；审批等无授权器的用户上下文无法证明名称可见。
  if (!ctx.authorize) return ctx.userId === SYSTEM_USER_ID;
  const authorize = authorizeInTransaction(ctx.authorize, tx);
  const deps = { authorize, clock: () => ctx.now };
  try {
    if (!(await authorize({ ...ctx, action: 'object.view', resource: ORGANIZATION, fields: [] }))) return false;
    const fields = await getModuleViewableFieldsInTransaction(deps, ctx, ORGANIZATION, tx);
    if (fields && (!fields.has('name') || !alsoRequired.every((field) => fields.has(field)))) return false;
    const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, ORGANIZATION, `${ORGANIZATION}.detail`);
    const creatorId = hasCreatorScope(scope)
      ? await creatorOf(tx, ctx.tenantId, departmentId, 'org.create', 'organization')
      : undefined;
    return scopeAllows(scope, { orgId: departmentId, creatorId });
  } catch {
    // 读权无法确认时仍返回本次业务拒绝，只用通用提示。
    return false;
  }
}

export class DepartmentDisabledError extends AppError {
  constructor(
    disabledOn: string,
    message: string,
    /** 供批量失败回执重放验权，单笔错误信封只序列化 AppError 的 code / message / details。 */
    readonly disclosedDepartmentId?: string,
  ) {
    super('VALIDATION_FAILED', message, { reason: DEPARTMENT_DISABLED_REASON, disabledOn });
  }
}

/** 入职日已在停用期内时沿用入职提示；其他情况提示停用日（W-433 / 436 / 437）。 */
export function departmentDisabledMessage(disabledOn: string, name?: string, entryDate?: string): string {
  const department = name === undefined ? '任职部门' : `任职部门【${name}】`;
  return entryDate !== undefined && disabledOn <= entryDate
    ? `${department}在入职日期（${entryDate}）时为停用状态，请检查`
    : `${department}已被停用（停用日期：${disabledOn}），请检查`;
}

export async function departmentDisabled(
  tx: Tx,
  ctx: EmploymentContext,
  departmentId: string,
  disabled: EmploymentDepartmentDisable,
  entryDate?: string,
): Promise<DepartmentDisabledError> {
  const showName = await canShowDepartmentName(tx, ctx, departmentId);
  return new DepartmentDisabledError(
    disabled.disabledOn,
    departmentDisabledMessage(disabled.disabledOn, showName ? disabled.name : undefined, entryDate),
    showName ? departmentId : undefined,
  );
}
