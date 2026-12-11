/**
 * R2-T08 §5.7 / §5.8 E3：编制结束口不能覆盖更晚的版本。提交 / 重提、审批同意与执行三处同一判断：组织集合名下、
 * 期间覆盖或晚于生效日的编制对象，只要有起始日晚于“结束日”（生效日与对象期间起点取晚者）的版本就拒绝。
 * 同意处的 409 只列出当前操作人读得到的对象（DEC-129 / DEC-1016），其余不计数、不提示，不泄露存在性。
 */
import { and, auditObjectCreators, eq, inArray, sql, type Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { AppError } from '../../errors.js';
import type { Authorizer } from '../../authorization.js';
import type { TenantContext } from '../../tenant-context.js';
import { rowsOf, type ApprovalContext } from '../approval/context.js';
import { hasCreatorScope } from '../permission/scope-audit.js';
import { laterAmong, NO_WRITES, plannedWriteObjects, type WritePlan } from './write-plan.js';
import { authorizeInTransaction, resolveModuleScopeInTransaction, scopeAllows } from '../permission/module-access.js';

/**
 * 当前操作人读得到编制的组织：与编制详情同一套当前读授权（编制对象查看权 + 详情页数据范围 `<对象>.detail`，
 * P2-2、DEC-1144 ③：实体级范围可能宽于详情页，用实体级会把详情页看不到的对象列进回执）。只按组织判，不含“本人创建”：
 * 回执里只有组织引用的场合（隐藏行折叠）用它；按编制对象判的 E3 用 `establishmentObjectsReadable`。
 */
export type ReadableOrgs = (orgIds: readonly string[]) => Promise<ReadonlySet<string>>;
/** 当前操作人读得到的编制对象（返回对象 ID）：组织范围命中，或范围含“本人创建”且为本人创建（P2-8，同编制详情）。 */
export type ReadableObjects = (objects: readonly LaterVersionObject[]) => Promise<ReadonlySet<string>>;

type ReadDeps = { readonly authorize: Authorizer; readonly clock: () => Date };

async function detailScope(tx: Tx, deps: ReadDeps, ctx: TenantContext) {
  const bound = { authorize: authorizeInTransaction(deps.authorize, tx), clock: deps.clock };
  const viewable = await bound.authorize({
    ...ctx,
    action: 'object.view',
    resource: MODULE_OBJECTS.establishment.code,
    fields: [],
  });
  if (!viewable) return undefined;
  const { code } = MODULE_OBJECTS.establishment;
  return resolveModuleScopeInTransaction(bound, ctx, tx, code, `${code}.detail`);
}

export function establishmentReadable(tx: Tx, deps: ReadDeps, ctx: TenantContext): ReadableOrgs {
  return async (orgIds) => {
    const scope = await detailScope(tx, deps, ctx);
    return scope ? new Set(orgIds.filter((orgId) => scopeAllows(scope, { orgId }))) : new Set();
  };
}

/** 批量取编制对象创建人（每个对象首个新增事件），与详情页 `creatorOf` 同源；范围不含“本人创建”时不查。 */
async function capacityCreators(tx: Tx, tenantId: string, ids: readonly string[]) {
  if (!ids.length) return new Map<string, string | null>();
  const rows = await tx
    .select({ id: auditObjectCreators.objectId, userId: auditObjectCreators.creatorUserId })
    .from(auditObjectCreators)
    .where(
      and(
        eq(auditObjectCreators.tenantId, tenantId),
        inArray(auditObjectCreators.objectId, [...ids]),
        eq(auditObjectCreators.action, 'establishment.capacity.create'),
        eq(auditObjectCreators.objectType, 'establishment-capacity'),
      ),
    )
    .orderBy(auditObjectCreators.createdAt);
  return new Map(rows.reverse().map(({ id, userId }) => [id, userId] as const)); // 反转后先到者留下
}

export function establishmentObjectsReadable(tx: Tx, deps: ReadDeps, ctx: TenantContext): ReadableObjects {
  return async (objects) => {
    const scope = await detailScope(tx, deps, ctx);
    if (!scope) return new Set();
    const creators = hasCreatorScope(scope)
      ? await capacityCreators(
          tx,
          ctx.tenantId,
          objects.map((object) => object.objectId),
        )
      : new Map<string, string | null>();
    return new Set(
      objects
        .filter((o) => scopeAllows(scope, { orgId: o.orgId, creatorId: creators.get(o.objectId) }))
        .map((o) => o.objectId),
    );
  };
}

/** 审批侧（同意 / 重提 / 编辑）：按审批路由注入的授权器取操作人范围；未注入按全不可读处理（fail-closed）。 */
export function approverReadable(tx: Tx, ctx: ApprovalContext): ReadableObjects {
  if (!ctx.exitEditAuthorize) return async () => new Set();
  return establishmentObjectsReadable(tx, { authorize: ctx.exitEditAuthorize, clock: () => ctx.now }, ctx);
}

export interface LaterVersionObject {
  readonly objectId: string;
  readonly orgId: string;
}

/**
 * 组织集合名下已有更晚版本的编制对象（按结束日口径）。不按“全局最后一版是否 ended”排除：E 当日仍有效、E 之后才结束的
 * 对象最后一版也是 ended，却正是 E3 要拦的；已在 E 或期间起点结束的对象没有更晚的版本，自然不命中（重跑幂等）。
 */
export async function laterEstablishmentVersions(
  tx: Tx,
  tenantId: string,
  orgIds: readonly string[],
  date: string,
): Promise<LaterVersionObject[]> {
  if (!orgIds.length) return [];
  return rowsOf<LaterVersionObject>(
    await tx.execute(sql`SELECT o.id AS "objectId", o.org_id AS "orgId" FROM establishment_objects o
      WHERE o.tenant_id=${tenantId} AND o.org_id=ANY(${`{${orgIds.join(',')}}`}::uuid[])
        AND o.period_end >= ${date}::date
        AND EXISTS (SELECT 1 FROM establishment_versions v WHERE v.tenant_id=o.tenant_id AND v.object_id=o.id
          AND v.start_date > greatest(${date}::date, o.period_start))
      ORDER BY o.org_id, o.period_start`),
  );
}

/**
 * 有更晚版本时 409 `EST_FUTURE_VERSION_EXISTS`。`readable` 给出当前操作人能读到的组织：先按读授权定出要查的组织，
 * 再查版本、列明细，读不到的对象既不拦也不计数，提交结果与“没有后续版本”相同（DEC-1016，DEC-1144 ②；这类对象由执行器
 * 兜底）。不传 `readable`（执行器）查全部组织，409 不带对象清单。
 */
export async function assertNoLaterEstablishmentVersions(
  tx: Tx,
  tenantId: string,
  orgIds: readonly string[],
  date: string,
  readable?: ReadableObjects,
  writes: WritePlan = NO_WRITES,
): Promise<void> {
  const stopped = await laterEstablishmentVersions(tx, tenantId, [...new Set(orgIds)], date);
  // 普通增减编与带编两侧：同一写入日 E 的实际对象，E 之后有版本即拒（P2-7）
  const written = await laterAmong(tx, tenantId, await plannedWriteObjects(tx, tenantId, date, writes), date);
  const later = [...new Map([...stopped, ...written].map((object) => [object.objectId, object])).values()];
  if (!later.length) return;
  // 先查全部再按读授权过滤：读不到的对象既不拦也不计数（DEC-1016），自建对象靠创建人判，必须拿到对象 ID 才能判
  const shown = readable ? await readable(later) : undefined;
  const objects = shown ? later.filter((object) => shown.has(object.objectId)) : later;
  if (!objects.length) return;
  throw new AppError('EST_FUTURE_VERSION_EXISTS', '涉及的编制已有更晚的版本，不能在生效日写入或结束', {
    objects: readable ? objects : [],
  });
}
