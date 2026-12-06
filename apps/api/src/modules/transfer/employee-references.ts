import type { Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import { EMPLOYMENT_OBJECT } from '../employment/context.js';
import { listEmployees } from '../employment/employees.js';
import type { EmploymentContext, PageQuery, PresetFields } from '../employment/types.js';
import type { JobKind } from '../job/metadata.js';
import { listJobObjects } from '../job/read-model.js';
import { invalid } from '../job/validation.js';
import { loadOrgSnapshot } from '../org/read-model.js';
import { resolveModuleScopeInTransaction } from '../permission/module-access.js';
import { readTransferSettings } from './configuration.js';

export type EmployeeReferenceDeps = Pick<TenantRouteDeps, 'authorize' | 'clock'>;

export const EMPLOYEE_JOB_FIELDS: Readonly<Record<string, JobKind>> = {
  positionId: 'positions',
  postId: 'posts',
  levelId: 'levels',
  gradeId: 'grades',
  sequenceId: 'sequences',
  professionalLineId: 'professional-lines',
};
const jobObjects: Readonly<Partial<Record<JobKind, string>>> = {
  positions: 'TenantBase.Position',
  posts: 'TenantBase.JobPost',
  levels: 'TenantBase.JobLevel',
  grades: 'TenantBase.JobGrade',
  sequences: 'TenantBase.JobSequence',
  'professional-lines': 'TenantBase.JobProfessionalLine',
};

const point: PageQuery = { limit: 1, offset: 0 };
const employmentScope = (tx: Tx, deps: EmployeeReferenceDeps, ctx: EmploymentContext) =>
  resolveModuleScopeInTransaction(deps, ctx, tx, EMPLOYMENT_OBJECT, `${EMPLOYMENT_OBJECT}.detail`);

export async function employeeJobChoices(
  tx: Tx,
  deps: EmployeeReferenceDeps,
  ctx: EmploymentContext,
  kind: JobKind,
  date: string,
  page: PageQuery,
  search: { readonly name?: string; readonly ids?: readonly string[] },
) {
  const object = jobObjects[kind];
  if (!object) throw new AppError('VALIDATION_FAILED', '字段不是引用字段');
  const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, object, `${object}.list`);
  return listJobObjects(tx, ctx.tenantId, kind, { ...page, ...search, asOf: date, enabled: true, scope });
}

export async function employeePersonChoices(
  tx: Tx,
  deps: EmployeeReferenceDeps,
  ctx: EmploymentContext,
  date: string,
  page: PageQuery,
  search: { readonly name?: string; readonly ids?: readonly string[] },
) {
  const scope = await employmentScope(tx, deps, ctx);
  return listEmployees(tx, ctx.tenantId, date, page, { ...search, status: 'employed' }, scope);
}

export async function employeeDepartmentChoices(
  tx: Tx,
  deps: EmployeeReferenceDeps,
  ctx: EmploymentContext,
  date: string,
  page: PageQuery,
  id?: string,
) {
  const settings = await readTransferSettings(tx, ctx.tenantId);
  const scope = settings.unrestrictTargetDepartment ? undefined : await employmentScope(tx, deps, ctx);
  return loadOrgSnapshot(tx, ctx.tenantId, date, page, { id, scope, includeDisabled: false });
}

/** 只检查本次显式引用。按 ID 查同一候选集，部门例外不扩张职位、职等、专业线或人员范围。 */
export async function requireEmployeeTransferReferences(
  tx: Tx,
  deps: EmployeeReferenceDeps,
  ctx: EmploymentContext,
  date: string,
  fields: Partial<PresetFields>,
) {
  if (fields.departmentId) {
    const choices = await employeeDepartmentChoices(tx, deps, ctx, date, point, fields.departmentId);
    if (!choices.length) throw new AppError('NOT_FOUND', '任职数据不存在');
  }
  for (const field of ['positionId', 'gradeId', 'professionalLineId'] as const) {
    const id = fields[field];
    if (!id) continue;
    const choices = await employeeJobChoices(tx, deps, ctx, EMPLOYEE_JOB_FIELDS[field]!, date, point, { ids: [id] });
    if (!choices.length) throw invalid(field, '引用对象不存在、未生效、已停用或不在当前租户');
  }
  if (fields.dottedManagerId) {
    const choices = await employeePersonChoices(tx, deps, ctx, date, point, { ids: [fields.dottedManagerId] });
    if (!choices.length) throw invalid('dottedManagerId', '经理在任职生效日必须处于在职状态且在可选范围内');
  }
  const subordinates = fields.addedSubordinateIds;
  if (subordinates?.length) {
    const choices = await employeePersonChoices(
      tx,
      deps,
      ctx,
      date,
      { limit: subordinates.length, offset: 0 },
      {
        ids: subordinates,
      },
    );
    if (choices.length !== subordinates.length) throw invalid('addedSubordinateIds', '新增下属不在可选范围');
  }
}
