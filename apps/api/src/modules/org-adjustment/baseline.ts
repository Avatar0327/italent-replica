/**
 * 组织明细基线（R2-T08 §2.5，BE-10b2）：建行时记目标组织生效日现行版本与组织 revision；提交（10c）前判外部变更，
 * 刷新基线（路由 8 单行 / 路由 9 整单）把基线改成当前值。刷新即使无变化也 revision + 1 并审计，便于追溯：
 * 每行一条明细审计；整单刷新另记一条申请单审计（空单、仅含新增行时也有，第 2 轮 P2-6）。
 * 刷新只确认版本，不豁免业务约束（整单校验照常按生效日重判）。
 */
import type { Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { loadOrgSnapshot } from '../org/read-model.js';
import { assertRowReachable, ROW_NOT_FOUND } from './hidden-rows.js';
import { auditItem, bumpRevision, loadItems, updateItem, type ItemsResult, type OrgItem } from './items-store.js';
import { ORG_INACTIVE } from './range.js';
import { audit, editable, type WriteContext } from './service.js';

export type OrgBaselines = ReadonlyMap<string, { versionId: string; revision: number }>;

/** DEC-1592：锁单后、判隐藏行前只取基线，缺失仍由 rebase 在原有拒绝之后报告。 */
export async function readOrgBaselines(
  tx: Tx,
  tenantId: string,
  effectiveDate: string,
  items: readonly OrgItem[],
  itemId?: string,
): Promise<OrgBaselines> {
  const targets = new Set(items.filter((item) => !itemId || item.id === itemId).map((item) => item.targetOrgId));
  targets.delete(null);
  if (!targets.size) return new Map();
  const snapshot = await loadOrgSnapshot(tx, tenantId, effectiveDate);
  return new Map(
    snapshot.filter((org) => targets.has(org.id)).map(({ id, versionId, revision }) => [id, { versionId, revision }]),
  );
}

export async function rebaseItem(
  tx: Tx,
  ctx: WriteContext,
  id: string,
  itemId: string,
  hidden: ReadonlySet<string>,
  orgs: OrgBaselines,
): Promise<ItemsResult> {
  const view = await editable(tx, ctx, id);
  const items = await loadItems(tx, ctx.tenantId, id);
  const item = items.find((row) => row.id === itemId);
  if (!item) throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
  assertRowReachable(items, itemId, hidden);
  return rebase(tx, ctx, view.approvalSubjectOrgId, id, orgs, [item]);
}

export async function rebaseAll(tx: Tx, ctx: WriteContext, id: string, orgs: OrgBaselines): Promise<ItemsResult> {
  const view = await editable(tx, ctx, id);
  const items = (await loadItems(tx, ctx.tenantId, id)).filter((item) => item.targetOrgId);
  const result = await rebase(tx, ctx, view.approvalSubjectOrgId, id, orgs, items);
  await audit(tx, ctx, 'org-adjustment.rebase', view, { ...view, revision: result.revision });
  return result;
}

async function rebase(
  tx: Tx,
  ctx: WriteContext,
  subjectOrgId: string,
  id: string,
  orgs: OrgBaselines,
  items: readonly OrgItem[],
): Promise<ItemsResult> {
  const missing = items.filter((item) => item.targetOrgId && !orgs.has(item.targetOrgId));
  if (missing.length) {
    throw new AppError('VALIDATION_FAILED', '组织在生效日不存在或未生效', {
      reason: ORG_INACTIVE,
      orgIds: missing.map((item) => item.targetOrgId),
    });
  }
  const after = items.map((item): OrgItem => {
    const org = item.targetOrgId ? orgs.get(item.targetOrgId) : undefined;
    return org ? { ...item, baseVersionId: org.versionId, baseOrgRevision: org.revision } : item;
  });
  for (const [index, item] of after.entries()) {
    await updateItem(tx, ctx.tenantId, id, item);
    await auditItem(tx, ctx, 'org-adjustment.rebase', { adjustmentId: id, subjectOrgId }, items[index]!, item);
  }
  return { adjustmentId: id, revision: await bumpRevision(tx, ctx, id), items: after };
}
