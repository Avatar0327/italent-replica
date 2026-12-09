/**
 * R2-T08 §5.7 / §5.8 E3：编制结束口不能覆盖更晚的版本。提交 / 重提、审批同意与执行三处同一判断：组织集合名下、
 * 期间覆盖或晚于生效日的编制对象，只要有起始日晚于“结束日”（生效日与对象期间起点取晚者）的版本就拒绝。
 * 同意处的 409 只列出当前操作人读得到的对象（DEC-129 / DEC-1016），其余不计数、不提示，不泄露存在性。
 */
import { sql, type Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { AppError } from '../../errors.js';
import type { Authorizer } from '../../authorization.js';
import type { TenantContext } from '../../tenant-context.js';
import { rowsOf, type ApprovalContext } from '../approval/context.js';
import { authorizeInTransaction, resolveModuleScopeInTransaction, scopeAllows } from '../permission/module-access.js';

/**
 * 当前操作人读得到编制的组织：与编制详情同一套当前读授权（编制对象查看权 + 详情页数据范围 `<对象>.detail`，
 * P2-2、DEC-1144 ③：实体级范围可能宽于详情页，用实体级会把详情页看不到的对象列进回执）；创建人规则按不可读处理，fail-closed。
 */
export type ReadableOrgs = (orgIds: readonly string[]) => Promise<ReadonlySet<string>>;

export function establishmentReadable(
  tx: Tx,
  deps: { readonly authorize: Authorizer; readonly clock: () => Date },
  ctx: TenantContext,
): ReadableOrgs {
  return async (orgIds) => {
    const bound = { authorize: authorizeInTransaction(deps.authorize, tx), clock: deps.clock };
    const viewable = await bound.authorize({
      ...ctx,
      action: 'object.view',
      resource: MODULE_OBJECTS.establishment.code,
      fields: [],
    });
    if (!viewable) return new Set();
    const { code } = MODULE_OBJECTS.establishment;
    const scope = await resolveModuleScopeInTransaction(bound, ctx, tx, code, `${code}.detail`);
    return new Set(orgIds.filter((orgId) => scopeAllows(scope, { orgId })));
  };
}

/** 审批侧（同意 / 重提 / 编辑）：按审批路由注入的授权器取操作人范围；未注入按全不可读处理（fail-closed）。 */
export function approverReadable(tx: Tx, ctx: ApprovalContext): ReadableOrgs {
  if (!ctx.exitEditAuthorize) return async () => new Set();
  return establishmentReadable(tx, { authorize: ctx.exitEditAuthorize, clock: () => ctx.now }, ctx);
}

export interface LaterVersionObject {
  readonly objectId: string;
  readonly orgId: string;
}

/** 组织集合名下已有更晚版本的编制对象（按结束日口径）。 */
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
        AND (SELECT NOT v.ended FROM establishment_versions v WHERE v.tenant_id=o.tenant_id AND v.object_id=o.id
             ORDER BY v.start_date DESC, v.version_no DESC LIMIT 1)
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
  readable?: ReadableOrgs,
): Promise<void> {
  const scope = readable ? [...(await readable([...new Set(orgIds)]))] : orgIds;
  const later = await laterEstablishmentVersions(tx, tenantId, scope, date);
  if (!later.length) return;
  throw new AppError('EST_FUTURE_VERSION_EXISTS', '涉及的编制已有更晚的版本，不能在停用日结束', {
    objects: readable ? later : [],
  });
}
