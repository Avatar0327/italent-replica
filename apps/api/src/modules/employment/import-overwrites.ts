import {
  and,
  auditEvents,
  eq,
  importAuditLinks as links,
  importRowResults as results,
  sql,
  type Tx,
} from '@italent/db';
import { auditQueryWindow, diffAuditFields, tenantLocalDate } from '@italent/domain';
import { notBefore, paginate, tenantRetention } from '../../audit/query.js';
import { eventColumns } from '../../audit/routes.js';
import { visibleChanges, type AuditViewer } from '../../audit/visibility.js';
import { importAuthority, type ImportViewer } from './import-authority.js';
import type { ImportKindHandler } from './import-kind.js';
import { isOverwrite } from './import-projection.js';

export async function overwritePage(
  tx: Tx,
  ctx: ImportViewer,
  handler: ImportKindHandler,
  id: string,
  viewer: AuditViewer,
  cursor: string | undefined,
  limit: number,
) {
  const { tenantId, timezone } = ctx;
  // DEC-198：清理前也要限制事件日期，覆盖记录不接受审计列表的查询区间。
  const retention = await tenantRetention(tx, tenantId);
  const { earliest } = auditQueryWindow(tenantLocalDate(ctx.clock(), timezone), retention);
  // §6.3 游标只定位本批中的顺序，不要求上一页末项仍可见。
  const after = cursor
    ? sql`(${links.sheet}, ${links.rowNo}, ${links.seq}) > (
        SELECT a.sheet, a.row_no, a.seq FROM import_audit_links a
        WHERE a.tenant_id=${tenantId} AND a.batch_id=${id} AND a.audit_event_id=${cursor}::uuid)`
    : undefined;
  const events = await tx
    .select({ link: links, event: eventColumns(viewer), status: results.status, decision: results.decision })
    .from(links)
    .innerJoin(auditEvents, and(eq(auditEvents.id, links.auditEventId), eq(auditEvents.tenantId, links.tenantId)))
    .innerJoin(
      results,
      and(
        eq(results.tenantId, links.tenantId),
        eq(results.batchId, links.batchId),
        eq(results.sheet, links.sheet),
        eq(results.rowNo, links.rowNo),
      ),
    )
    .where(
      and(
        eq(links.tenantId, tenantId),
        eq(links.batchId, id),
        viewer.dataChanges,
        notBefore(sql`${auditEvents.occurredAt}`, earliest, timezone),
        after,
      ),
    )
    .orderBy(links.sheet, links.rowNo, links.seq);

  const items = [];
  for (const { link, event, status, decision } of events) {
    if (!isOverwrite(status, decision)) continue;
    const { sheet, rowNo, targetType, targetId } = link;
    const object = handler.overwriteObject?.(targetType);
    if (!object || !ctx.authorities.has(object)) continue;
    const auth = await importAuthority(tx, ctx, object, 'view');
    if (!(await auth.scopePredicate({ id: targetId, access: 'read' }))) continue;

    const [row] = await viewer.redact(tx, [event]);
    if (!row) continue;
    const allowed = viewer.fieldsOf(row.objectType, row.action, row.linkagePaths, row);
    const changes = row.changes ?? diffAuditFields(row.before, row.after);
    const fields = visibleChanges(changes, allowed).map(({ field, from, to }) => ({ field, before: from, after: to }));
    if (!fields.length) continue;
    const targetCode = (await handler.targetCode?.(tx, ctx, targetType, targetId)) ?? null;
    const { actorUserId: operatorId, occurredAt: operatedAt } = row;
    items.push({
      id: row.id,
      record: { sheet, rowNo, targetType, targetId, targetCode, operatorId, operatedAt, fields },
    });
    if (items.length > limit) break;
  }
  return paginate(items, limit);
}
