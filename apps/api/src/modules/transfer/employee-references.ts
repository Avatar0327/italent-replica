import type { Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import { EMPLOYMENT_OBJECT } from '../employment/context.js';
import { departmentDisabled } from '../employment/department-disabled-error.js';
import { unavailableEmploymentManager } from '../employment/references.js';
import { ineligibleTransferSubordinate } from '../employment/transfer-linkage.js';
import { listEmployees } from '../employment/employees.js';
import type { EmploymentContext, PageQuery, PresetFields } from '../employment/types.js';
import type { JobKind } from '../job/metadata.js';
import { listJobObjects } from '../job/read-model.js';
import { invalid, unavailableJobReference } from '../job/validation.js';
import { employmentDepartmentDisable } from '../org/employment-validity.js';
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

interface EmployeeReferenceSearch {
  readonly name?: string;
  readonly ids?: readonly string[];
  readonly includeUnavailable?: true;
}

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
  { includeUnavailable, ...search }: EmployeeReferenceSearch,
) {
  const object = jobObjects[kind];
  if (!object) throw new AppError('VALIDATION_FAILED', '字段不是引用字段');
  const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, object, `${object}.list`);
  return listJobObjects(tx, ctx.tenantId, kind, {
    ...page,
    ...search,
    asOf: date,
    enabled: includeUnavailable ? undefined : true,
    includeExpired: includeUnavailable,
    scope,
  });
}

export async function employeePersonChoices(
  tx: Tx,
  deps: EmployeeReferenceDeps,
  ctx: EmploymentContext,
  date: string,
  page: PageQuery,
  { includeUnavailable, ...search }: EmployeeReferenceSearch,
) {
  const scope = await employmentScope(tx, deps, ctx);
  return listEmployees(
    tx,
    ctx.tenantId,
    date,
    page,
    { ...search, status: includeUnavailable ? undefined : 'employed' },
    scope,
  );
}

export async function employeeDepartmentChoices(
  tx: Tx,
  deps: EmployeeReferenceDeps,
  ctx: EmploymentContext,
  date: string,
  page: PageQuery,
  { id, includeUnavailable }: { readonly id?: string; readonly includeUnavailable?: true } = {},
) {
  const settings = await readTransferSettings(tx, ctx.tenantId);
  const scope = settings.unrestrictTargetDepartment ? undefined : await employmentScope(tx, deps, ctx);
  return loadOrgSnapshot(tx, ctx.tenantId, date, page, {
    id,
    scope,
    includeDisabled: includeUnavailable ?? false,
    includeExpired: includeUnavailable,
  });
}

async function requireEmployeeDepartmentReference(
  tx: Tx,
  deps: EmployeeReferenceDeps,
  ctx: EmploymentContext,
  date: string,
  id: string,
) {
  const [department] = await employeeDepartmentChoices(tx, deps, ctx, date, point, { id, includeUnavailable: true });
  if (department?.enabled && department.stopDate >= date) return;
  // 停用与失效均沿用已有原因和名称裁剪。只有先命中候选范围，才查询并披露停用状态。
  if (department) {
    const disabled = await employmentDepartmentDisable(tx, ctx.tenantId, id, date);
    if (disabled) throw await departmentDisabled(tx, ctx, id, disabled);
  }
  throw new AppError('NOT_FOUND', '任职数据不存在');
}

/** 显式引用必须命中同一候选范围。范围内但已不可用时恢复原业务校验口径；不可用值仍不能保存。 */
export async function requireEmployeeTransferReferences(
  tx: Tx,
  deps: EmployeeReferenceDeps,
  ctx: EmploymentContext,
  date: string,
  fields: Partial<PresetFields>,
) {
  if (fields.departmentId) await requireEmployeeDepartmentReference(tx, deps, ctx, date, fields.departmentId);
  for (const field of ['positionId', 'gradeId', 'professionalLineId'] as const) {
    const id = fields[field];
    if (!id) continue;
    const kind = EMPLOYEE_JOB_FIELDS[field]!;
    const [choice] = await employeeJobChoices(tx, deps, ctx, kind, date, point, {
      ids: [id],
      includeUnavailable: true,
    });
    if (!choice) throw unavailableJobReference(field);
    if (!choice.enabled || choice.stopDate < date) throw unavailableJobReference(kind);
  }
  if (fields.dottedManagerId) {
    const [choice] = await employeePersonChoices(tx, deps, ctx, date, point, {
      ids: [fields.dottedManagerId],
      includeUnavailable: true,
    });
    if (!choice) throw invalid('dottedManagerId', '经理在任职生效日必须处于在职状态且在可选范围内');
    if (choice.status !== 'employed') throw unavailableEmploymentManager();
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
        includeUnavailable: true,
      },
    );
    if (choices.length !== subordinates.length) throw invalid('addedSubordinateIds', '新增下属不在可选范围');
    if (choices.some(({ status }) => status !== 'employed')) throw ineligibleTransferSubordinate();
  }
}
