import { sql, withTenant, type Tx } from '@italent/db';
import { EXIT_IMPORT_HISTORY_PAGE_SIZE as size } from '@italent/domain';
import type { Context } from 'hono';
import { AppError } from '../../errors.js';
import type { TenantRouteModule } from '../../routes.js';
import { tenantOf, type TenantEnv } from '../../tenant-context.js';
import {
  historyPage,
  parseExitImportHistoryQuery,
  publicStatus,
  type ExitImportHistoryItem,
} from './exit-import-history.js';
import { requireImportBatch } from './import-access.js';
import { ImportAuthorities, type ImportViewer } from './import-authority.js';
import { ImportKindRegistry } from './import-kind.js';
import { projectImportResults } from './import-projection.js';
import { rowsOf } from './record-store.js';

function summary(view: Awaited<ReturnType<typeof projectImportResults>>) {
  const { total, counts, conflictCount } = view;
  const overwrittenCount = 'overwrittenCount' in view ? view.overwrittenCount : 0;
  const skippedCount = counts.skipped ?? 0;
  return { total, conflictCount, overwrittenCount, skippedCount };
}

function missing(error: unknown) {
  if (error instanceof AppError && error.status < 500) return new AppError('NOT_FOUND', '导入批次不存在');
  throw error;
}

type Batch = Pick<ExitImportHistoryItem, 'id' | 'fileName' | 'createdAt' | 'filesExpired' | 'submitterName'> & {
  kind: string;
  status: string;
};

async function history(tx: Tx, ctx: ImportViewer, c: Context) {
  const { page, statuses, from, to } = parseExitImportHistoryQuery(c);
  const kind = c.req.query('kind');
  if (kind && !['exit', 'onboard', 'assignment', 'tenant'].includes(kind))
    throw new AppError('VALIDATION_FAILED', '导入类型不合法');
  const { tenantId, userId, timezone } = ctx;
  const ids = rowsOf<{ id: string }>(
    await tx.execute(sql`SELECT id FROM exit_import_batches
    WHERE tenant_id=${tenantId} AND submitted_by=${userId}
    ${kind ? sql`AND kind=${kind}` : sql``}
    ${from ? sql`AND created_at>=${from}::date::timestamp AT TIME ZONE ${timezone}` : sql``}
    ${to ? sql`AND created_at<(${to}::date+1)::timestamp AT TIME ZONE ${timezone}` : sql``}`),
  );
  // §8.2 只拿候选 id，先逐批复核，再读状态和展示信息。
  const allowed = [];
  for (const { id } of ids) {
    try {
      const type = await requireImportBatch(tx, ctx, id, 'rows');
      if (type === 'exit' || ctx.kinds.get(type).object) allowed.push(id);
    } catch (error) {
      missing(error);
    }
  }
  const batches = rowsOf<Batch>(
    await tx.execute(sql`SELECT id,kind,status,file_name AS "fileName",created_at AS "createdAt",
    (purged_at IS NOT NULL OR coalesce(expires_at<=now(),false)) AS "filesExpired",
    (SELECT display_name FROM tenant_member_accounts(ARRAY[submitted_by]) LIMIT 1) AS "submitterName"
    FROM exit_import_batches WHERE tenant_id=${tenantId} AND submitted_by=${userId}
    AND id=ANY(${'{' + allowed.join(',') + '}'}::uuid[]) ORDER BY created_at DESC,id DESC`),
  ).filter((b) => !statuses.length || statuses.includes(publicStatus(b.status)));
  const start = (page - 1) * size;
  const items = [];
  for (const batch of batches.slice(start, start + size)) {
    const status = publicStatus(batch.status);
    const view = await projectImportResults(tx, ctx, batch.id, undefined, { totals: true, limit: 0 });
    const errors = 'errorCount' in view ? view.errorCount : view.total;
    const errorCount = status === 'running' ? null : errors;
    items.push({ ...batch, status, ...summary(view), errorCount, hasErrorFile: !!errorCount });
  }
  return { items, page, total: batches.length, hasNext: start + size < batches.length };
}

export const registerImportRoutes: TenantRouteModule = (router, deps) => {
  const registry = deps.imports ?? { kinds: new ImportKindRegistry(), authorities: new ImportAuthorities() };
  const reader = (c: Context<TenantEnv>) => ({
    ...tenantOf(c),
    ...registry,
    authorize: deps.authorize,
    clock: deps.clock,
  });
  router.get('/api/tenant/imports/batches', async (c) => {
    const ctx = reader(c);
    return c.json(await withTenant(deps.db, ctx.tenantId, (tx) => history(tx, ctx, c)));
  });
  router.get('/api/tenant/imports/batches/:id/rows', async (c) => {
    const ctx = reader(c);
    try {
      const page = historyPage(c);
      const offset = (page - 1) * size;
      const { status, conflictKind } = c.req.query();
      const id = c.req.param('id');
      const result = await withTenant(deps.db, ctx.tenantId, (tx) =>
        projectImportResults(tx, ctx, id, undefined, { totals: true, status, conflictKind, offset, limit: size }),
      );
      const items = result.items.map((row) =>
        'exit' in row ? { rowNo: row.rowNo, reason: row.errors[0]?.reason } : row,
      );
      return c.json({ ...summary(result), counts: result.counts, items, page, hasNext: offset + size < result.total });
    } catch (error) {
      throw missing(error);
    }
  });
};
