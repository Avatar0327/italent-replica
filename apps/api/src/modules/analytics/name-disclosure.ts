/**
 * 看板明细名称披露（F-542，DEC-961；FE-R2f 设计 §8 U5）：明细行默认只带 ID，名称按接收者对“被披露对象”的权限补充，
 * 与 F-599 同口径——读取端不宽于授权端：
 * - 人员 / 账号背后的人员姓名 = 人员对象查看权 ∩ 人员 name 字段权 ∩ 人员列表数据范围；
 * - 组织名称 = 组织对象查看权 ∩ 组织 name 字段权 ∩ 组织数据范围。
 * 看板自己的查看权与范围只决定“能看到哪些行”，不放宽名称；无字段权、范围外、撤权后一律不进结果（调用方填 null）。
 * 五个看板、导出之外的全部明细来源都走这一份，所以披露与否不因明细来源而异。
 */
import { sql, withTenant, type Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { rowsOf } from '../employment/read-model.js';
import { personnelHooks } from '../employment/personnel-hooks.js';
import { personScope } from '../personnel/access.js';
import {
  getModuleViewableFields,
  resolveModuleScope,
  scopeSql,
  type ModuleScope,
} from '../permission/module-access.js';
import { listPersonAccess, listPersonField } from '../permission/person-list-projection.js';

const ORGANIZATION_OBJECT = MODULE_OBJECTS.organization.code;
const NAME_FIELD = 'name';
const arrayOf = (ids: readonly string[]) => `{${ids.join(',')}}`;
const unique = (ids: readonly (string | null | undefined)[]) => [...new Set(ids.filter((id): id is string => !!id))];

export type Names = ReadonlyMap<string, string>;
const NONE: Names = new Map();

export interface NameDisclosure {
  /** 员工 ID → 姓名。 */
  employees(tx: Tx, ids: readonly (string | null | undefined)[]): Promise<Names>;
  /** 账号 ID → 其绑定员工的姓名（未绑定员工的账号没有名称）。 */
  users(tx: Tx, ids: readonly (string | null | undefined)[]): Promise<Names>;
  /** 组织 ID → asOf 当日有效版本的名称。 */
  organizations(tx: Tx, ids: readonly (string | null | undefined)[], asOf: string): Promise<Names>;
}

/** 请求内解析一次权限，之后按页批量取名；没有披露权时各方法直接返回空，不碰数据库。 */
export async function resolveNameDisclosure(deps: TenantRouteDeps, ctx: TenantContext): Promise<NameDisclosure> {
  const person = await listPersonAccess(deps, ctx);
  const personal = listPersonField(person, NAME_FIELD);
  const orgFields = await getModuleViewableFields(deps, ctx, ORGANIZATION_OBJECT);
  const orgViewable = await deps.authorize({ ...ctx, action: 'object.view', resource: ORGANIZATION_OBJECT });
  const organizational = orgViewable && (orgFields === undefined || orgFields.has(NAME_FIELD));
  const orgScope: ModuleScope | undefined = organizational
    ? await resolveModuleScope(deps, ctx, undefined, ORGANIZATION_OBJECT)
    : undefined;

  const personName = sql`${personnelHooks.currentName(ctx.tenantId, sql`e.id`, sql`e.name`)}`;
  async function employees(tx: Tx, ids: readonly (string | null | undefined)[]): Promise<Names> {
    const list = unique(ids);
    if (!personal || !list.length) return NONE;
    const rows = rowsOf<{ id: string; name: string }>(
      await tx.execute(sql`SELECT e.id, (${personName})::text AS name FROM employment_employees e
        WHERE e.tenant_id=${ctx.tenantId} AND e.id=ANY(${arrayOf(list)}::uuid[]) AND ${personScope(person.context)}`),
    );
    return new Map(rows.map((row) => [row.id, row.name]));
  }
  async function users(tx: Tx, ids: readonly (string | null | undefined)[]): Promise<Names> {
    const list = unique(ids);
    if (!personal || !list.length) return NONE;
    const rows = rowsOf<{ id: string; name: string }>(
      await tx.execute(sql`SELECT u.user_id AS id, (${personName})::text AS name
        FROM permission_user_person_links u
        JOIN employment_employees e ON e.tenant_id=u.tenant_id AND e.id=u.employee_id
        WHERE u.tenant_id=${ctx.tenantId} AND u.user_id=ANY(${arrayOf(list)}::uuid[])
          AND ${personScope(person.context)}`),
    );
    return new Map(rows.map((row) => [row.id, row.name]));
  }
  async function organizations(tx: Tx, ids: readonly (string | null | undefined)[], asOf: string): Promise<Names> {
    const list = unique(ids);
    if (!orgScope || !list.length) return NONE;
    const rows = rowsOf<{ id: string; name: string }>(
      await tx.execute(sql`SELECT DISTINCT ON (v.org_id) v.org_id AS id, v.name
        FROM org_versions v
        WHERE v.tenant_id=${ctx.tenantId} AND v.org_id=ANY(${arrayOf(list)}::uuid[]) AND v.start_date<=${asOf}::date
          AND ${scopeSql(orgScope, { org: sql`v.org_id` })}
        ORDER BY v.org_id, v.start_date DESC, v.version_no DESC`),
    );
    return new Map(rows.map((row) => [row.id, row.name]));
  }
  return { employees, users, organizations };
}

/** 没披露到的名称统一是 null，调用方不需要区分“无权”与“无此人”。 */
export const nameOf = (names: Names, id: string | null | undefined): string | null =>
  (id ? names.get(id) : undefined) ?? null;

interface PersonOrgRow {
  readonly employeeId: string | null;
  readonly organizationId: string | null;
}

/** 明细行带员工 / 组织 ID 的看板（B48 / B49 / B50 / B55）共用：补 employeeName / organizationName，其余键原样保留。 */
export async function withPersonOrgNames<T extends PersonOrgRow>(
  disclosure: NameDisclosure,
  tx: Tx,
  asOf: string,
  items: readonly T[],
) {
  const [people, orgs] = await Promise.all([
    disclosure.employees(
      tx,
      items.map((item) => item.employeeId),
    ),
    disclosure.organizations(
      tx,
      items.map((item) => item.organizationId),
      asOf,
    ),
  ]);
  return items.map((item) => ({
    ...item,
    employeeName: nameOf(people, item.employeeId),
    organizationName: nameOf(orgs, item.organizationId),
  }));
}

/** 路由一步到位：解析权限 + 在租户事务里补名称。 */
export async function discloseNames<T extends PersonOrgRow>(
  deps: TenantRouteDeps,
  ctx: TenantContext,
  asOf: string,
  items: readonly T[],
) {
  const disclosure = await resolveNameDisclosure(deps, ctx);
  return withTenant(deps.db, ctx.tenantId, (tx) => withPersonOrgNames(disclosure, tx, asOf, items));
}

type ProcessRow = Readonly<Record<string, unknown>>;
const idOf = (row: ProcessRow, key: string) => (typeof row[key] === 'string' ? (row[key] as string) : null);

/** B51 在途明细（7.2.05）的四个名称列；只有带这些 ID 列的行（在途明细）才补名称，其它组件的明细原样返回。 */
export async function withProcessNames<T extends ProcessRow>(
  disclosure: NameDisclosure,
  tx: Tx,
  asOf: string,
  items: readonly T[],
) {
  const column = (key: string) => items.map((row) => idOf(row, key));
  const [approvers, initiators, managers, departments] = await Promise.all([
    disclosure.users(tx, column('currentApproverUserId')),
    disclosure.users(tx, column('initiatorUserId')),
    disclosure.employees(tx, column('directManagerId')),
    disclosure.organizations(tx, column('departmentId'), asOf),
  ]);
  return items.map((row) =>
    'initiatorUserId' in row
      ? {
          ...row,
          currentApproverName: nameOf(approvers, idOf(row, 'currentApproverUserId')),
          initiatorName: nameOf(initiators, idOf(row, 'initiatorUserId')),
          directManagerName: nameOf(managers, idOf(row, 'directManagerId')),
          departmentName: nameOf(departments, idOf(row, 'departmentId')),
        }
      : row,
  );
}
