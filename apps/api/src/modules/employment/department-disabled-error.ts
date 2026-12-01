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

/** F-612：停用校验读到的组织版本只有在操作人可读组织详情的名称时才可进入错误信封。 */
async function canShowDepartmentName(tx: Tx, ctx: EmploymentContext, departmentId: string): Promise<boolean> {
  // 定时生效的系统主体保留原审计诊断；审批等无授权器的用户上下文无法证明名称可见。
  if (!ctx.authorize) return ctx.userId === SYSTEM_USER_ID;
  const authorize = authorizeInTransaction(ctx.authorize, tx);
  const deps = { authorize, clock: () => ctx.now };
  try {
    if (!(await authorize({ ...ctx, action: 'object.view', resource: ORGANIZATION, fields: [] }))) return false;
    const fields = await getModuleViewableFieldsInTransaction(deps, ctx, ORGANIZATION, tx);
    if (fields && !fields.has('name')) return false;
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

/** 入职日已在停用期内时沿用入职提示；其他情况提示停用日（W-433 / 436 / 437）。 */
export async function departmentDisabled(
  tx: Tx,
  ctx: EmploymentContext,
  departmentId: string,
  disabled: EmploymentDepartmentDisable,
  entryDate?: string,
): Promise<AppError> {
  const department = (await canShowDepartmentName(tx, ctx, departmentId)) ? `任职部门【${disabled.name}】` : '任职部门';
  const atEntry = entryDate !== undefined && disabled.disabledOn <= entryDate;
  return new AppError(
    'VALIDATION_FAILED',
    atEntry
      ? `${department}在入职日期（${entryDate}）时为停用状态，请检查`
      : `${department}已被停用（停用日期：${disabled.disabledOn}），请检查`,
    { reason: 'EMPLOYMENT_DEPARTMENT_DISABLED', disabledOn: disabled.disabledOn },
  );
}
