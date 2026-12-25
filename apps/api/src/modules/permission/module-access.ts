import { sql, type Tx } from '@italent/db';
import { ORG_EMPLOYEE_APP, tenantLocalDate } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import type { Authorizer } from '../../authorization.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { EMPTY_SCOPE, type ModuleScope, type ScopeQuery, type ScopeTerm } from './scope-types.js';
import { managedPersonsSql, reportingPersonsSql } from './scope-persons.js';
import { objectCatalog } from './catalog.js';
export type { ModuleScope } from './scope-types.js';

/**
 * 数据范围按（用户 × 应用）存一份（DEC-043）：按对象登记的所属应用解析（人才标准 TalentCenter 等独立应用，R3-T01）；
 * 未登记的对象与不带对象的查询沿用组织员工应用。
 */
export function scopeAppOf(objectCode: string | undefined): string {
  return (objectCode && objectCatalog.get(objectCode)?.application) || ORG_EMPLOYEE_APP;
}

interface AuthorizationOptions {
  /** F-648 确认链接已在同一租户事务内从当日读模型判定负责身份。 */
  readonly managerActive: boolean;
}

interface AccessProvider {
  scope(query: ScopeQuery, tx?: Tx): Promise<ModuleScope>;
  authorize(request: Parameters<Authorizer>[0], tx: Tx, options?: AuthorizationOptions): Promise<boolean>;
  fields(tenantId: string, userId: string, objectCode: string, tx?: Tx, asOf?: string): Promise<ReadonlySet<string>>;
  editableFields?(
    tenantId: string,
    userId: string,
    objectCode: string,
    tx: Tx,
    asOf: string,
  ): Promise<ReadonlySet<string>>;
}
const providers = new WeakMap<Authorizer, AccessProvider>();
export function registerScopeProvider(authorize: Authorizer, provider: AccessProvider): void {
  providers.set(authorize, provider);
}
export function authorizeInTransaction(authorize: Authorizer, tx: Tx, options?: AuthorizationOptions): Authorizer {
  const provider = providers.get(authorize);
  if (!provider) return authorize;
  const bound: Authorizer = (request) => provider.authorize(request, tx, options);
  providers.set(bound, provider);
  return bound;
}

type Deps = Pick<TenantRouteDeps, 'authorize' | 'db' | 'clock'>;

/**
 * Current rights also govern historical reads (AGENTS §10). asOf is a business query date,
 * never a client-controlled permission time machine. The raw resolver takes a trusted asOf.
 */
export async function resolveModuleScope(
  deps: Deps,
  ctx: TenantContext,
  _asOf?: string,
  objectCode?: string,
  pageCode?: string,
  viewCode?: string,
): Promise<ModuleScope> {
  const provider = providers.get(deps.authorize);
  if (provider)
    return provider.scope({
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      appCode: scopeAppOf(objectCode),
      asOf: tenantLocalDate(deps.clock(), ctx.timezone),
      ...(objectCode ? { objectCode } : {}),
      // This API owns both the page and its data source; neither identifier comes from query parameters.
      ...(pageCode ? { pageCode, dataSourceCode: pageCode } : {}),
      // Extra identity see-all target only (establishment schemes, DEC-121); never selects page/datasource policies.
      ...(viewCode ? { viewCode } : {}),
    });
  // Explicit trusted Authorizer injection is also an authorization boundary. Unset/false is EMPTY.
  const all = await deps.authorize({ ...ctx, action: 'data.scope.all', resource: objectCode ?? ORG_EMPLOYEE_APP });
  return all ? { ...EMPTY_SCOPE, all: true, hasDataPermission: true, source: 'identity' } : EMPTY_SCOPE;
}

/**
 * 同 resolveModuleScope，但在调用方的租户事务内解析（不另开连接）。审批中心在成员停用的平台事务内判断替代人的
 * 数据范围（DEC-123）时使用。
 */
export async function resolveModuleScopeInTransaction(
  deps: Pick<Deps, 'authorize' | 'clock'>,
  ctx: TenantContext,
  tx: Tx,
  objectCode: string,
  pageCode?: string,
  viewCode?: string,
): Promise<ModuleScope> {
  const provider = providers.get(deps.authorize);
  if (provider) {
    const asOf = tenantLocalDate(deps.clock(), ctx.timezone);
    const query = { tenantId: ctx.tenantId, userId: ctx.userId, appCode: scopeAppOf(objectCode), asOf, objectCode };
    return provider.scope(
      { ...query, ...(pageCode ? { pageCode, dataSourceCode: pageCode } : {}), ...(viewCode ? { viewCode } : {}) },
      tx,
    );
  }
  const all = await deps.authorize({ ...ctx, action: 'data.scope.all', resource: objectCode });
  return all ? { ...EMPTY_SCOPE, all: true, hasDataPermission: true, source: 'identity' } : EMPTY_SCOPE;
}

export async function getModuleViewableFields(
  deps: Deps,
  ctx: TenantContext,
  objectCode: string,
): Promise<ReadonlySet<string> | undefined> {
  const provider = providers.get(deps.authorize);
  if (provider)
    return provider.fields(
      ctx.tenantId,
      ctx.userId,
      objectCode,
      undefined,
      tenantLocalDate(deps.clock(), ctx.timezone),
    );
  return (await deps.authorize({ ...ctx, action: 'data.scope.all', resource: objectCode })) ? undefined : new Set();
}

/** 同 getModuleViewableFields，但在调用方的租户事务内解析（不另开连接；审批流转内用，R1-T07）。 */
export async function getModuleViewableFieldsInTransaction(
  deps: Pick<Deps, 'authorize' | 'clock'> & Partial<Pick<Deps, 'db'>>,
  ctx: TenantContext,
  objectCode: string,
  tx: Tx,
): Promise<ReadonlySet<string> | undefined> {
  const provider = providers.get(deps.authorize);
  if (provider)
    return provider.fields(ctx.tenantId, ctx.userId, objectCode, tx, tenantLocalDate(deps.clock(), ctx.timezone));
  return (await deps.authorize({ ...ctx, action: 'data.scope.all', resource: objectCode })) ? undefined : new Set();
}

export async function trimModuleResponse<T extends object>(
  deps: Deps,
  ctx: TenantContext,
  objectCode: string,
  value: T,
): Promise<Partial<T>>;
export async function trimModuleResponse<T extends object>(
  deps: Deps,
  ctx: TenantContext,
  objectCode: string,
  value: T[],
): Promise<Partial<T>[]>;
export async function trimModuleResponse(deps: Deps, ctx: TenantContext, objectCode: string, value: object | object[]) {
  const fields = await getModuleViewableFields(deps, ctx, objectCode);
  if (fields === undefined) return value;
  return Array.isArray(value)
    ? value.map((row) => trimModuleFields(objectCode, fields, row))
    : trimModuleFields(objectCode, fields, value);
}

// Validation/result envelopes are protocol metadata, not configurable business fields (DEC-080 b).
const RESPONSE_ENVELOPE = new Set([
  'valid',
  'errors',
  'warnings',
  'canSubmit',
  'requiresConfirmation',
  'isBeyondEstablishment',
]);

/** 响应字段裁剪也可用于已经在租户事务内解析完字段权的投影。 */
export function trimModuleFields<T extends object>(
  objectCode: string,
  fields: ReadonlySet<string> | undefined,
  row: T,
): Partial<T> {
  if (fields === undefined) return row;
  const person = ['TenantBase.Employee', 'TenantBase.EmployeeInformation'].includes(objectCode);
  return Object.fromEntries(
    Object.entries(row).filter(
      ([field]) => RESPONSE_ENVELOPE.has(field) || fields.has(person && field === 'avatar' ? 'name' : field),
    ),
  ) as Partial<T>;
}

function terms(scope: ModuleScope): readonly ScopeTerm[] {
  return scope.terms ?? [{ dimension: 'management', orgIds: scope.orgIds, personIds: scope.personIds }];
}
interface Target {
  readonly orgId?: string | null;
  readonly personId?: string | null;
  readonly creatorId?: string | null;
}
export function scopeAllows(scope: ModuleScope, target: Target): boolean {
  if (scope.all) return true;
  return terms(scope).some((term) => {
    if (term.dimension === 'using_user') return !!target.creatorId && target.creatorId === term.creatorId;
    if (term.dimension === 'reporting')
      return !term.personQuery && !!target.personId && term.personIds.includes(target.personId);
    if (term.dimension === 'organization')
      return 'orgId' in target
        ? !!target.orgId && term.orgIds.includes(target.orgId)
        : !term.personQuery && !!target.personId && term.personIds.includes(target.personId);
    const checks: boolean[] = [];
    if ('orgId' in target) checks.push(!!target.orgId && term.orgIds.includes(target.orgId));
    if ('personId' in target)
      checks.push(!!target.personId && (!!term.personQuery || term.personIds.includes(target.personId)));
    return checks.length > 0 && checks.every(Boolean);
  });
}
interface Columns {
  readonly org?: SQL;
  readonly person?: SQL;
  readonly creator?: SQL;
}
const inIds = (column: SQL | undefined, ids: readonly string[]) =>
  column && ids.length ? sql`${column} = ANY(${`{${ids.join(',')}}`}::uuid[])` : sql`false`;
function personSql(term: ScopeTerm, person: SQL | undefined): SQL {
  if (!person) return sql`false`;
  if (term.personQuery?.kind === 'organization')
    return managedPersonsSql(term.personQuery.tenantId, term.personQuery.asOf, term.orgIds, person);
  if (term.personQuery?.kind === 'reporting')
    return reportingPersonsSql(
      term.personQuery.tenantId,
      term.personQuery.asOf,
      term.personQuery.managerId,
      term.personQuery.mode,
      person,
    );
  return inIds(person, term.personIds);
}
/** SQL-side scope predicates precede LIMIT/OFFSET; no full-tenant result filtering. */
export function scopeSql(scope: ModuleScope, columns: Columns): SQL {
  if (scope.all) return sql`true`;
  const predicates = terms(scope).map((term) => {
    if (term.dimension === 'using_user') {
      return columns.creator && term.creatorId ? sql`${columns.creator} = ${term.creatorId}::uuid` : sql`false`;
    }
    if (term.dimension === 'reporting') return personSql(term, columns.person);
    if (term.dimension === 'organization')
      return columns.org ? inIds(columns.org, term.orgIds) : personSql(term, columns.person);
    const both: SQL[] = [];
    if (columns.org) both.push(inIds(columns.org, term.orgIds));
    if (columns.person) both.push(personSql(term, columns.person));
    return both.length ? sql`(${sql.join(both, sql` AND `)})` : sql`false`;
  });
  return predicates.length ? sql`(${sql.join(predicates, sql` OR `)})` : sql`false`;
}

/** Point checks use the same relational predicate as list/detail SQL; personnel IDs are not materialized. */
export async function scopeAllowsInTransaction(tx: Tx, scope: ModuleScope, target: Target): Promise<boolean> {
  if (scope.all) return true;
  const result = await tx.execute(
    sql`SELECT ${scopeSql(scope, {
      ...('orgId' in target && target.orgId ? { org: sql`${target.orgId}::uuid` } : {}),
      ...('personId' in target && target.personId ? { person: sql`${target.personId}::uuid` } : {}),
      ...('creatorId' in target && target.creatorId ? { creator: sql`${target.creatorId}::uuid` } : {}),
    })} AS allowed`,
  );
  const rows = (Array.isArray(result) ? result : (result as { rows: { allowed: boolean }[] }).rows) as {
    allowed: boolean;
  }[];
  return rows[0]?.allowed === true;
}

/** DEC-178：联动对象独立解析当前范围，不能沿用源对象的看全部权限或选择例外。 */
export async function linkedObjectScope(
  tx: Tx,
  ctx: TenantContext & { authorize?: Authorizer; now: Date; scope?: ModuleScope },
  objectCode: string,
) {
  const provider = ctx.authorize && providers.get(ctx.authorize);
  return provider
    ? provider.scope(
        {
          tenantId: ctx.tenantId,
          userId: ctx.userId,
          appCode: scopeAppOf(objectCode),
          asOf: tenantLocalDate(ctx.now, ctx.timezone),
          objectCode,
        },
        tx,
      )
    : ctx.scope;
}

/** 当前事务内解析完整可编辑字段集合，避免按字段重复查询身份与组织树。 */
export async function editableModuleFields(
  authorize: Authorizer,
  tx: Tx,
  ctx: TenantContext & { now: Date },
  objectCode: string,
) {
  return providers
    .get(authorize)
    ?.editableFields?.(ctx.tenantId, ctx.userId, objectCode, tx, tenantLocalDate(ctx.now, ctx.timezone));
}

/** 同一租户快照内复用审计读取链。隐式 scope / fields 也必须使用该事务。 */
export function tenantDepsInTransaction(deps: TenantRouteDeps, tx: Tx): TenantRouteDeps {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  const provider = providers.get(deps.authorize);
  if (provider) {
    registerScopeProvider(authorize, {
      ...provider,
      authorize: (request, _tx, options) => provider.authorize(request, tx, options),
      scope: (query) => provider.scope(query, tx),
      fields: (tenantId, userId, code, _tx, asOf) => provider.fields(tenantId, userId, code, tx, asOf),
    });
  }
  // 下游 withTenant 在同一连接中使用保存点。
  return { ...deps, db: tx, authorize };
}
