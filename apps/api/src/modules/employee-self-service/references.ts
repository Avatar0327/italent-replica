import { type Tx } from '@italent/db';
import type { TenantRouteDeps } from '../../routes.js';
import { AppError } from '../../errors.js';
import { employeeName } from '../employment/employees.js';
import { employmentTypeName } from '../employment/employment-types.js';
import { businessDate } from '../employment/fields.js';
import type { EmploymentContext, PageQuery } from '../employment/types.js';
import { loadJobObject } from '../job/read-model.js';
import { loadOrgSnapshot } from '../org/read-model.js';
import { transferFieldAccess } from './access.js';
import { managerChoices } from '../transfer/employee-managers.js';
import { EMPLOYEE_READONLY_FIELDS } from './policy.js';

import {
  EMPLOYEE_JOB_FIELDS,
  employeeDepartmentChoices,
  employeeJobChoices,
  employeePersonChoices,
} from '../transfer/employee-references.js';

const PERSON_FIELDS = new Set(['directManagerId', 'dottedManagerId', 'addedSubordinateIds']);

/** 仅接受可信原值、服务端带出值或已通过候选校验的值，不能直接传入客户端字段。 */
export async function referenceLabels(tx: Tx, ctx: EmploymentContext, fields: Record<string, unknown>, date: string) {
  const labels: Record<string, string> = {};
  for (const [field, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) continue;
    if (field === 'departmentId')
      labels[field] = (await loadOrgSnapshot(tx, ctx.tenantId, date, undefined, { id: value }))[0]?.name ?? '';
    else if (EMPLOYEE_JOB_FIELDS[field])
      labels[field] = (await loadJobObject(tx, ctx.tenantId, EMPLOYEE_JOB_FIELDS[field], value, date))?.name ?? '';
    else if (PERSON_FIELDS.has(field)) labels[field] = await employeeName(tx, ctx.tenantId, value);
    // F-323b（DEC-706）：人员类别存字典 ID，按本租户字典取当前名称
    else if (field === 'employmentType') labels[field] = (await employmentTypeName(tx, ctx.tenantId, value)) ?? '';
  }
  return labels;
}

/** DEC-209：经理走新部门上级链；员工只读职务字典不开放候选。 */
export async function referenceChoices(
  tx: Tx,
  deps: TenantRouteDeps,
  ctx: EmploymentContext,
  code: string,
  date: string,
  name: string,
  page: PageQuery,
  departmentId?: string,
) {
  businessDate(date);
  if (!(await transferFieldAccess(tx, deps, ctx)).has(code)) throw new AppError('FORBIDDEN', '无权查看此字段');
  if (EMPLOYEE_READONLY_FIELDS.has(code)) return [];
  if (code === 'directManagerId') return managerChoices(tx, ctx, date, departmentId, name, page);
  if (PERSON_FIELDS.has(code)) {
    const items = await employeePersonChoices(tx, deps, ctx, date, page, { name });
    return items.map(({ id, name, avatar }) => ({ id, name, avatar: avatar ?? null }));
  }
  if (code === 'departmentId') {
    const items = await employeeDepartmentChoices(tx, deps, ctx, date, page);
    return items.map(({ id, fullName, name, parents, level }) => ({
      id,
      name: fullName || name,
      parentId: parents.admin?.parentId ?? null,
      level,
    }));
  }
  const kind = EMPLOYEE_JOB_FIELDS[code];
  if (!kind) throw new AppError('VALIDATION_FAILED', '字段不是引用字段');
  const items = await employeeJobChoices(tx, deps, ctx, kind, date, page, name ? { name } : {});
  return items.map(({ id, name }) => ({ id, name }));
}
