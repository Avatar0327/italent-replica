/**
 * F-361① S2 第 2 轮：档案删除拒绝的投影（设计 §2.3，DEC-1016 / DEC-177）。
 * 拒绝响应只披露操作人**此刻**有权读到的对象：命令跑完后在新的租户事务里重新解析当前读范围与字段权，
 * 不沿用入口旧上下文（命令等待期间权限可能已被部分收回）；联动项还按目标对象自身的读口径逐个复核——
 * 组织走组织详情范围，员工走任职行可见性（DEC-177）。不能证明全部可见就整体换成通用提示。
 * 通用 DELETE /businesses/:id 不经此处，响应契约不变。
 */
import { withTenant } from '@italent/db';
import { MODULE_OBJECTS, tenantLocalDate } from '@italent/domain';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import {
  authorizeInTransaction,
  getModuleViewableFieldsInTransaction,
  resolveModuleScopeInTransaction,
  scopeAllows,
  type ModuleScope,
} from '../permission/module-access.js';
import { creatorOf, hasCreatorScope } from '../permission/scope-audit.js';
import { EMPLOYEE_OBJECT, EMPLOYMENT_OBJECT, requireEmployeeInScope } from './context.js';
import { getEmployee } from './employees.js';
import {
  disclosePendingApplications,
  LINKED_CHANGES_REASON,
  LinkedChangesError,
  PendingApplicationError,
  ReportingCycleDeletionError,
  type LinkageTargets,
} from './deletion-guards.js';
import { visibleEmploymentRecords } from './visibility.js';
import type { EmploymentContext } from './types.js';
import type { Tx } from '@italent/db';

const GENERIC_LINKED_MESSAGE = '该记录联动改写的结果仍在，请先处理后再删除';
const ORGANIZATION_OBJECT = MODULE_OBJECTS.organization.code;

type Viewable = ReadonlySet<string> | undefined;
const can = (viewable: Viewable, field: string) => viewable === undefined || viewable.has(field);

const ORG_ROLE_FIELDS: Readonly<Record<string, string>> = {
  personInCharge: 'personInChargeId',
  person_in_charge: 'personInChargeId',
  shopOwner: 'shopOwnerId',
  shop_owner: 'shopOwnerId',
  hrbp: 'hrbpId',
};

/** 投影时刻重新解析出的读口径：员工详情范围 / 组织详情范围与两个对象的可查看字段。 */
interface ReadView {
  readonly ctx: EmploymentContext;
  readonly tx: Tx;
  readonly employeeFields: Viewable;
  readonly orgScope: ModuleScope;
  readonly orgFields: Viewable;
  /** 员工详情接口（`GET /employees/:id`）的现行读口径：对象查看权、详情范围与可看字段。 */
  readonly person: {
    readonly canView: boolean;
    readonly scope: ModuleScope;
    readonly fields: Viewable;
    /** 数据范围“看全部”的受信旁路：详情入口对旁路也要逐员工复核读权（同 `bindEmployeeResource`）。 */
    readonly bypass: boolean;
    readonly mayRead: (employeeId: string) => Promise<boolean>;
  };
}

async function resolveReadView(deps: TenantRouteDeps, ctx: EmploymentContext, tx: Tx): Promise<ReadView> {
  const bound = { ...deps, authorize: authorizeInTransaction(deps.authorize, tx) };
  const detail = (object: string) => resolveModuleScopeInTransaction(bound, ctx, tx, object, `${object}.detail`);
  const [employeeScope, orgScope, employeeFields, orgFields, personScope, personFields, canView, bypass] =
    await Promise.all([
      detail(EMPLOYMENT_OBJECT),
      detail(ORGANIZATION_OBJECT),
      getModuleViewableFieldsInTransaction(bound, ctx, EMPLOYMENT_OBJECT, tx),
      getModuleViewableFieldsInTransaction(bound, ctx, ORGANIZATION_OBJECT, tx),
      detail(EMPLOYEE_OBJECT),
      getModuleViewableFieldsInTransaction(bound, ctx, EMPLOYEE_OBJECT, tx),
      bound.authorize({ ...ctx, action: 'object.view', resource: EMPLOYEE_OBJECT }),
      bound.authorize({ ...ctx, action: 'data.scope.all' }),
    ]);
  const mayRead = async (resource: string) => bound.authorize({ ...ctx, action: 'tenant.employment.read', resource });
  const person = { canView, scope: personScope, fields: personFields, bypass, mayRead };
  return { ctx: { ...ctx, scope: employeeScope }, tx, employeeFields, orgScope, orgFields, person };
}

/** 组织按组织详情接口的读口径：范围命中（含创建人维度）才算可见；下级展开由范围解析器已给出的 orgIds 承担。 */
async function orgsVisible(view: ReadView, orgIds: readonly string[]): Promise<boolean> {
  for (const orgId of orgIds) {
    const creatorId = hasCreatorScope(view.orgScope)
      ? await creatorOf(view.tx, view.ctx.tenantId, orgId, 'org.create', 'organization')
      : undefined;
    if (!scopeAllows(view.orgScope, { orgId, creatorId })) return false;
  }
  return true;
}

/** 员工按任职行可见性（范围按部门或员工当前部门命中）；员工必须属于本租户，空列表不算可见。 */
async function employeesVisible(view: ReadView, employeeIds: readonly string[]): Promise<boolean> {
  const rows = employeeIds.map((employeeId) => ({ employeeId, departmentId: null }));
  const visible = await visibleEmploymentRecords(view.tx, view.ctx.tenantId, view.ctx.scope, rows);
  return visible.length > 0 && visible.every(Boolean);
}

/**
 * 一个人按员工详情接口的两步口径可读：入口先 `bindEmployeeResource`（受信旁路要有该员工读权；其余按最新任职快照判范围，
 * 范围外同 404，即 `requireEmployeeInScope`），再用详情的取数函数（按任职时间线当前行判范围）。两步都过才算可读。
 */
async function personReadable(view: ReadView, employeeId: string, asOf: string): Promise<boolean> {
  const { scope, bypass, mayRead } = view.person;
  try {
    if (bypass && !(await mayRead(employeeId))) return false;
    await requireEmployeeInScope(view.tx, { ...view.ctx, scope }, employeeId);
    await getEmployee(view.tx, view.ctx.tenantId, employeeId, asOf, scope);
    return true;
  } catch {
    return false;
  }
}

/**
 * 路径人员按员工详情接口的口径复核：对象查看权 + `name` 字段权 + 逐人详情范围（`personReadable`）；
 * 同时仍要求任职行可见（DEC-177）。循环汇报的实名路径逐个拼了员工姓名，证明不了每个人都可见就不披露。
 */
async function peopleVisible(view: ReadView, employeeIds: readonly string[]): Promise<boolean> {
  const { canView, fields } = view.person;
  if (!canView || !can(fields, 'name') || !(await employeesVisible(view, employeeIds))) return false;
  const asOf = tenantLocalDate(view.ctx.now, view.ctx.timezone);
  for (const id of new Set(employeeIds)) if (!(await personReadable(view, id, asOf))) return false;
  return true;
}

async function targetsVisible(view: ReadView, targets: LinkageTargets | undefined): Promise<boolean> {
  if (!targets) return false;
  const { orgIds, employeeIds } = targets;
  if (!orgIds?.length && !employeeIds?.length) return false;
  return (
    (!orgIds?.length || (await orgsVisible(view, orgIds))) &&
    (!employeeIds?.length || (await employeesVisible(view, employeeIds)))
  );
}

function fieldsShown(view: ReadView, change: { readonly [key: string]: unknown; readonly kind: string }): boolean {
  switch (change.kind) {
    case 'organization': {
      const roles = Array.isArray(change.roles) ? (change.roles as string[]) : [];
      return (
        can(view.orgFields, 'name') &&
        can(view.orgFields, 'id') &&
        roles.every((role) => ORG_ROLE_FIELDS[role] !== undefined && can(view.orgFields, ORG_ROLE_FIELDS[role]!))
      );
    }
    case 'directManager':
      return can(view.employeeFields, 'directManagerId');
    case 'dutySubordinate':
      return can(view.employeeFields, change.relation === 'direct' ? 'directManagerId' : 'dottedManagerId');
    case 'dutyOrgRole':
      return (
        typeof change.role === 'string' &&
        ORG_ROLE_FIELDS[change.role] !== undefined &&
        can(view.orgFields, ORG_ROLE_FIELDS[change.role]!)
      );
    default:
      return false; // 合同、兼职等无法验权的种类与未知种类一律不披露
  }
}

/** 逐项关系都能证明目标对象可见且字段可看才原样披露；否则整体通用提示（含混合权限）。 */
async function projectLinked(view: ReadView, error: LinkedChangesError): Promise<AppError> {
  const linkages = (error.details as { linkages: { kind: string }[] }).linkages;
  for (const [index, change] of linkages.entries()) {
    if (!fieldsShown(view, change) || !(await targetsVisible(view, error.targets[index]))) return genericLinked(error);
  }
  return error;
}

function genericLinked(error: AppError): AppError {
  return new AppError(error.code, GENERIC_LINKED_MESSAGE, { reason: LINKED_CHANGES_REASON });
}

/** 循环汇报：经理字段可看，且路径上的人都按员工详情口径可见、姓名字段可看，才给完整路径（DEC-177）。 */
async function projectCycle(view: ReadView, error: ReportingCycleDeletionError): Promise<AppError> {
  if (!can(view.employeeFields, 'directManagerId')) return error;
  return (await peopleVisible(view, error.path)) ? error.disclosed : error;
}

async function project(deps: TenantRouteDeps, ctx: EmploymentContext, error: AppError): Promise<AppError> {
  try {
    return await withTenant(deps.db, ctx.tenantId, async (tx) => {
      const view = await resolveReadView(deps, ctx, tx);
      if (error instanceof PendingApplicationError)
        return disclosePendingApplications(tx, view.ctx, error, view.employeeFields, { trimStatus: true });
      if (error instanceof ReportingCycleDeletionError) return projectCycle(view, error);
      return projectLinked(view, error as LinkedChangesError);
    });
  } catch {
    // 投影自身失败（权限读取、数据库）也 fail-closed：只给通用提示，不让明细随错误路径泄露
    return error instanceof LinkedChangesError ? genericLinked(error) : error;
  }
}

/** 档案删除的拒绝入口：在途申请、循环汇报、联动三类拒绝按当前权限投影，其余错误原样抛出。 */
export async function discloseRecordDeleteBlock<T>(deps: TenantRouteDeps, ctx: EmploymentContext, write: Promise<T>) {
  try {
    return await write;
  } catch (error) {
    if (
      error instanceof PendingApplicationError ||
      error instanceof ReportingCycleDeletionError ||
      error instanceof LinkedChangesError
    )
      throw await project(deps, ctx, error);
    throw error;
  }
}
