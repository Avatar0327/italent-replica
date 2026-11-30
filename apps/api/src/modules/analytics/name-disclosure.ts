/**
 * 看板明细名称披露（F-542，DEC-961；FE-R2f 设计 §8 U5）：明细行默认只带 ID，名称按接收者对“被披露对象”的权限补充，
 * 与 F-599 同口径——读取端不宽于授权端：
 * - 人员 / 账号背后的人员姓名 = 人员对象查看权 ∩ 人员 name 字段权 ∩ 人员列表数据范围；
 * - 组织名称 = 组织对象查看权 ∩ 组织 name 字段权 ∩ 组织详情页的数据范围（含创建人规则：详情 404 的组织不给名称）。
 * 看板自己的查看权与范围只决定“能看到哪些行”，不放宽名称；无字段权、范围外、撤权后一律不进结果（调用方填 null）。
 * 五个看板、导出之外的全部明细来源都走这一份，所以披露与否不因明细来源而异。
 */
import { sql, withTenant, type Tx } from '@italent/db';
import { MODULE_OBJECTS, PERSONNEL_OBJECT } from '@italent/domain';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { rowsOf } from '../employment/read-model.js';
import { personnelHooks } from '../employment/personnel-hooks.js';
import { personScope } from '../personnel/access.js';
import { getModuleViewableFields, resolveModuleScope, scopeSql } from '../permission/module-access.js';
import { listPersonAccess, listPersonField } from '../permission/person-list-projection.js';
import { creatorSql } from '../permission/scope-audit.js';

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
  /**
   * 在打开租户事务之前先解析要用到的范围：范围解析走独立连接，放进事务里会占住连接再等连接。
   * 没有要查的 ID（flag 为 false）的一侧不解析。
   */
  prepare(wants: { people: boolean; organizations: boolean }): Promise<void>;
}

/** 请求内最多算一次；并发调用共享同一个 promise。 */
function once<T>(compute: () => Promise<T>): () => Promise<T> {
  let cached: Promise<T> | undefined;
  return () => (cached ??= compute());
}

/**
 * 请求内按需解析权限，之后按页批量取名。没有披露权、没有要查的 ID 时不解析该对象的数据范围；
 * 范围解析失败（如 413 范围过大）只让对应名称为 null，不影响明细行（行只由看板自己的权限与范围决定）。
 */
export function resolveNameDisclosure(deps: TenantRouteDeps, ctx: TenantContext): NameDisclosure {
  /** 人员：对象查看权 + name 字段权通过后才取人员列表范围；返回 undefined = 不披露。 */
  const personAccess = once(async () => {
    const viewable = await deps.authorize({ ...ctx, action: 'object.view', resource: PERSONNEL_OBJECT });
    const fields = await getModuleViewableFields(deps, ctx, PERSONNEL_OBJECT);
    if (!viewable || (fields !== undefined && !fields.has(NAME_FIELD))) return undefined;
    return failClosed(async () => {
      const person = await listPersonAccess(deps, ctx);
      return listPersonField(person, NAME_FIELD) ? person : undefined;
    });
  });
  /** 组织：与组织详情页同口径——取详情页范围（含“使用用户”创建人规则），详情 404 的组织不披露名称。 */
  const orgAccess = once(async () => {
    const viewable = await deps.authorize({ ...ctx, action: 'object.view', resource: ORGANIZATION_OBJECT });
    const fields = await getModuleViewableFields(deps, ctx, ORGANIZATION_OBJECT);
    if (!viewable || (fields !== undefined && !fields.has(NAME_FIELD))) return undefined;
    return failClosed(() =>
      resolveModuleScope(deps, ctx, undefined, ORGANIZATION_OBJECT, `${ORGANIZATION_OBJECT}.detail`),
    );
  });

  const personName = sql`${personnelHooks.currentName(ctx.tenantId, sql`e.id`, sql`e.name`)}`;
  async function employees(tx: Tx, ids: readonly (string | null | undefined)[]): Promise<Names> {
    const list = unique(ids);
    const person = list.length ? await personAccess() : undefined;
    if (!person) return NONE;
    const rows = rowsOf<{ id: string; name: string }>(
      await tx.execute(sql`SELECT e.id, (${personName})::text AS name FROM employment_employees e
        WHERE e.tenant_id=${ctx.tenantId} AND e.id=ANY(${arrayOf(list)}::uuid[]) AND ${personScope(person.context)}`),
    );
    return new Map(rows.map((row) => [row.id, row.name]));
  }
  async function users(tx: Tx, ids: readonly (string | null | undefined)[]): Promise<Names> {
    const list = unique(ids);
    const person = list.length ? await personAccess() : undefined;
    if (!person) return NONE;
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
    const orgScope = list.length ? await orgAccess() : undefined;
    if (!orgScope) return NONE;
    // 先取 asOf 当日起始的最新版本，再判到期：到期的组织不回退到更早的旧版本（与 org/read-model 同口径）
    const creator = creatorSql(ctx.tenantId, sql`v.org_id`, 'org.create', 'organization');
    const rows = rowsOf<{ id: string; name: string }>(
      await tx.execute(sql`SELECT v.org_id AS id, v.name FROM (
          SELECT DISTINCT ON (org_id) org_id, name, stop_date FROM org_versions
          WHERE tenant_id=${ctx.tenantId} AND org_id=ANY(${arrayOf(list)}::uuid[]) AND start_date<=${asOf}::date
          ORDER BY org_id, start_date DESC, version_no DESC
        ) v
        WHERE v.stop_date>=${asOf}::date AND ${scopeSql(orgScope, { org: sql`v.org_id`, creator })}`),
    );
    return new Map(rows.map((row) => [row.id, row.name]));
  }
  async function prepare(wants: { people: boolean; organizations: boolean }): Promise<void> {
    await Promise.all([wants.people ? personAccess() : undefined, wants.organizations ? orgAccess() : undefined]);
  }
  return { employees, users, organizations, prepare };
}

/** 范围解析失败（如 413 范围过大）按“不披露”处理；非业务错误（数据库故障等）照常抛出。 */
async function failClosed<T>(resolve: () => Promise<T | undefined>): Promise<T | undefined> {
  try {
    return await resolve();
  } catch (error) {
    if (error instanceof AppError) return undefined;
    throw error;
  }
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

/** 路由一步到位：先（按需）解析权限，再在租户事务里补名称。 */
export async function discloseNames<T extends PersonOrgRow>(
  deps: TenantRouteDeps,
  ctx: TenantContext,
  asOf: string,
  items: readonly T[],
) {
  const disclosure = resolveNameDisclosure(deps, ctx);
  await disclosure.prepare({
    people: unique(items.map((item) => item.employeeId)).length > 0,
    organizations: unique(items.map((item) => item.organizationId)).length > 0,
  });
  return withTenant(deps.db, ctx.tenantId, (tx) => withPersonOrgNames(disclosure, tx, asOf, items));
}

type ProcessRow = Readonly<Record<string, unknown>>;
const idOf = (row: ProcessRow, key: string) => (typeof row[key] === 'string' ? (row[key] as string) : null);

/** B51 在途明细（7.2.05）的四个名称列；只有带这些 ID 列的行（在途明细）才补名称，其它组件的明细原样返回。 */
export async function discloseProcessNames<T extends ProcessRow>(
  deps: TenantRouteDeps,
  ctx: TenantContext,
  asOf: string,
  items: readonly T[],
) {
  const disclosure = resolveNameDisclosure(deps, ctx);
  const column = (key: string) => items.map((row) => idOf(row, key));
  await disclosure.prepare({
    people:
      unique([...column('currentApproverUserId'), ...column('initiatorUserId'), ...column('directManagerId')]).length >
      0,
    organizations: unique(column('departmentId')).length > 0,
  });
  return withTenant(deps.db, ctx.tenantId, (tx) => withProcessNames(disclosure, tx, asOf, items, column));
}

async function withProcessNames<T extends ProcessRow>(
  disclosure: NameDisclosure,
  tx: Tx,
  asOf: string,
  items: readonly T[],
  column: (key: string) => (string | null)[],
) {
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
