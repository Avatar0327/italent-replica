/**
 * Offer 编辑命令的摘要新增字段（entrySync / replacedOfferId）授权（F-650a1 r3b P2-6）。
 * 命令台账只存命令结果本身，摘要里这两项要在回查时按“当前”权限重新判定：仍有 Offer 编辑权，且本单与被替换的原单
 * 仍在当前实体写范围内（与 PUT 同一口径）；任一不满足，摘要退回八键，由前端按 404 / 结果未知之外的既有语义处理。
 */
import { and, eq, inArray, offers, type Tx } from '@italent/db';
import { OFFER_OBJECT } from '@italent/domain';
import { requirePermission } from '../../authorization.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { authorizeInTransaction, resolveModuleScopeInTransaction, scopeAllows } from '../permission/module-access.js';

/** Offer 编辑接口的命令类型（commandTypeOf 口径）。 */
export const OFFER_EDIT_COMMAND = 'PUT /api/tenant/offers/:id';

export async function offerEditResultVisible(
  tx: Tx,
  deps: TenantRouteDeps,
  ctx: TenantContext,
  body: unknown,
): Promise<boolean> {
  const record = body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const ids = [...new Set([record.id, record.replacedOfferId].filter((id): id is string => typeof id === 'string'))];
  if (!ids.length) return false;
  try {
    const authorize = authorizeInTransaction(deps.authorize, tx);
    await requirePermission(authorize, { ...ctx, action: 'object.update', resource: OFFER_OBJECT, fields: [] });
    const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, OFFER_OBJECT);
    const rows = await tx
      .select({ departmentId: offers.departmentId, createdBy: offers.createdBy })
      .from(offers)
      .where(and(eq(offers.tenantId, ctx.tenantId), inArray(offers.id, ids)));
    return (
      rows.length === ids.length &&
      rows.every((row) => scopeAllows(scope, { orgId: row.departmentId, creatorId: row.createdBy }))
    );
  } catch (error) {
    if (error instanceof AppError && (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND')) return false;
    throw error;
  }
}
