import { sql, withTenant, type Tx } from '@italent/db';
import { EXIT_IMPORT_HISTORY_PAGE_SIZE as size } from '@italent/domain';
import type { Context } from 'hono';
import { cursorOf, pageLimit } from '../../audit/query.js';
import { auditViewer } from '../../audit/visibility.js';
import { tenantDepsInTransaction } from '../permission/module-access.js';
import { overwritePage } from './import-overwrites.js';
import { AppError } from '../../errors.js';
import type { TenantRouteModule } from '../../routes.js';
import { tenantOf, type TenantEnv } from '../../tenant-context.js';
import {
  historyPage,
  parseExitImportHistoryQuery,
  publicStatus,
  type ExitImportHistoryItem,
} from './exit-import-history.js';
import { downloadImport } from './import-download.js';
import { writeBatch } from './import-writes.js';
import { registered, requireImportBatch } from './import-access.js';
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

function batchStatus(status: string) {
  return status === 'stopped' || status === 'expired' ? status : publicStatus(status);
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
    const type = await requireImportBatch(tx, ctx, id, 'rows').catch((error: unknown) => {
      if (error instanceof AppError && error.status >= 400 && error.status < 500) return null;
      throw error;
    });
    if (type && registered(ctx, type)) allowed.push(id);
  }
  const batches = rowsOf<Batch>(
    await tx.execute(sql`SELECT id,kind,status,file_name AS "fileName",created_at AS "createdAt",
    (purged_at IS NOT NULL OR coalesce(expires_at<=now(),false)) AS "filesExpired",
    (SELECT display_name FROM tenant_member_accounts(ARRAY[submitted_by]) LIMIT 1) AS "submitterName"
    FROM exit_import_batches WHERE tenant_id=${tenantId} AND submitted_by=${userId}
    AND id=ANY(${'{' + allowed.join(',') + '}'}::uuid[]) ORDER BY created_at DESC,id DESC`),
  ).filter((b) => !statuses.length || statuses.some((status) => status === batchStatus(b.status)));
  const start = (page - 1) * size;
  const items = [];
  for (const batch of batches.slice(start, start + size)) {
    const status = batchStatus(batch.status);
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
  router.put('/api/tenant/imports/batches/:id/decisions', (c) =>
    writeBatch(c, deps.db, reader(c), c.req.param('id'), 'decisions'),
  );
  router.post('/api/tenant/imports/batches/:id/execute', (c) =>
    writeBatch(c, deps.db, reader(c), c.req.param('id'), 'execute'),
  );
  router.get('/api/tenant/imports/batches', async (c) => {
    const ctx = reader(c);
    return c.json(await withTenant(deps.db, ctx.tenantId, (tx) => history(tx, ctx, c)));
  });
  router.get('/api/tenant/imports/batches/:id/error-file', (c) =>
    downloadImport(deps, reader(c), c.req.param('id'), 'error-file'),
  );
  router.get('/api/tenant/imports/batches/:id/receipt-file', (c) =>
    downloadImport(deps, reader(c), c.req.param('id'), 'receipt-file'),
  );
  router.get('/api/tenant/imports/batches/:id/source-file', (c) =>
    downloadImport(deps, reader(c), c.req.param('id'), 'source-file'),
  );
  router.get('/api/tenant/imports/batches/:id/rows', async (c) => {
    const actor = reader(c);
    const id = c.req.param('id');
    return withTenant(deps.db, actor.tenantId, async (tx) => {
      const kind = await requireImportBatch(tx, actor, id, 'rows');
      const ctx = kind === 'exit' ? actor : { ...actor, authorize: tenantDepsInTransaction(deps, tx).authorize };
      if (!registered(ctx, kind)) throw new AppError('NOT_FOUND', '导入批次不存在');
      const page = historyPage(c);
      const offset = (page - 1) * size;
      const { status, conflictKind } = c.req.query();
      const result = await projectImportResults(tx, ctx, id, undefined, {
        totals: true,
        trimReasons: true,
        status,
        conflictKind,
        offset,
        limit: size,
      });
      const items = result.items.map(({ targetRevision: _revision, targetFingerprint: _fingerprint, ...row }) =>
        'exit' in row ? { rowNo: row.rowNo, reason: row.errors[0]?.reason } : row,
      );
      return c.json({ ...summary(result), counts: result.counts, items, page, hasNext: offset + size < result.total });
    });
  });
  router.get('/api/tenant/imports/batches/:id/overwrites', async (c) => {
    const actor = reader(c);
    const id = c.req.param('id');
    return withTenant(
      deps.db,
      actor.tenantId,
      async (tx) => {
        const bound = tenantDepsInTransaction(deps, tx);
        const ctx = { ...actor, authorize: bound.authorize };
        const kind = await requireImportBatch(tx, ctx, id, 'overwrites');
        if (kind === 'exit' || !registered(ctx, kind)) throw new AppError('NOT_FOUND', '导入批次不存在');
        const cursor = cursorOf(c);
        const limit = pageLimit(c);
        const viewer = await auditViewer(bound, ctx);
        const page = await overwritePage(tx, ctx, ctx.kinds.get(kind), id, viewer, cursor, limit);
        if (page.nextCursor) c.header('X-Next-Cursor', page.nextCursor);
        return c.json(page.items.map((item) => item.record));
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  });
};
