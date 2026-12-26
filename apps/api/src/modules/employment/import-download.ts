import { sql, withTenant, type Tx } from '@italent/db';
import { recordOperationLog } from '../../audit/record.js';
import { currentAuditRequest } from '../../audit/request-context.js';
import { auditViewer } from '../../audit/visibility.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import { XLSX_CONTENT_TYPE } from '../analytics/stat-report-export.js';
import { attachmentHeader, columnLetters, StatSheet } from '../analytics/stat-xlsx.js';
import { getModuleViewableFieldsInTransaction, tenantDepsInTransaction } from '../permission/module-access.js';
import { registered, requireImportBatch } from './import-access.js';
import type { ImportViewer } from './import-authority.js';
import { overwritePage } from './import-overwrites.js';
import type { ImportFileColumn, ImportKindHandler, ImportSourceRow } from './import-kind.js';
import { projectImportResults, REASON_DISCLOSURE } from './import-projection.js';
import { importWorkbook } from './import-workbook.js';
import { rowsOf } from './record-store.js';

const labels = { 'error-file': '错误文件', 'receipt-file': '回执文件', 'source-file': '原文件' };
type FileOp = keyof typeof labels;
type Batch = { fileName: string; status: string; manifest: { sheet: string }[] };
const results: Record<string, string> = {
  succeeded: '成功',
  failed: '失败',
  overwritten: '覆盖',
  skipped: '跳过',
  pending: '待执行',
  already_done: '已完成',
  not_executed: '未执行',
  succeeded_with_warning: '成功（有警告）',
};
const headers = {
  'source-file': [],
  'error-file': ['结果与失败原因', '原文件行号'],
  'receipt-file': ['结果', '失败原因', '原文件行号', '目标编码', '覆盖字段名清单'],
};
const fieldReasons = new Set(['REF_NOT_FOUND', 'FIELD_WRITE_FORBIDDEN', 'IGNORED_ON_OVERWRITE']);
const missing = () => new AppError('NOT_FOUND', '导入批次不存在');

function write(sheet: StatSheet, row: number, cells: string[]) {
  cells.forEach((cell, i) => sheet.set(columnLetters(i + 1) + row, String(cell)));
}

async function columnPlan(tx: Tx, ctx: ImportViewer, columns: readonly ImportFileColumn[], op: FileOp) {
  const titles = new Map(columns.map((c) => [c.letter, c.title]));
  const visible = new Set<string>();
  const rights = new Map<string, ReadonlySet<string> | undefined>();
  // DEC-1537② 只按登记列定宽，原始行中的尾格不能改变布局。
  let width = 0;
  for (const { letter, object, field } of columns) {
    if (!/^[A-Z]{1,3}$/.test(letter)) continue;
    const index = [...letter].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
    width = Math.max(width, index);
    if (object === null && field === null) visible.add(letter);
    else if (object && field) {
      if (!rights.has(object)) rights.set(object, await getModuleViewableFieldsInTransaction(ctx, ctx, object, tx));
      if (rights.get(object)?.has(field)) visible.add(letter);
    }
  }
  if (width + headers[op].length > 16384) throw missing();
  const letters = Array.from({ length: width }, (_, i) => columnLetters(i + 1));
  return { letters, visible, headers: letters.map((letter) => titles.get(letter) ?? letter) };
}

async function overwriteNames(
  tx: Tx,
  bound: TenantRouteDeps,
  ctx: ImportViewer,
  handler: ImportKindHandler,
  id: string,
) {
  const viewer = await auditViewer(bound, ctx);
  const page = await overwritePage(tx, ctx, handler, id, viewer, undefined, Number.MAX_SAFE_INTEGER);
  const names = new Map<string, Set<string>>();
  for (const { record } of page.items) {
    const key = record.sheet + ':' + record.rowNo;
    const fields = names.get(key) ?? new Set<string>();
    for (const { field } of record.fields) fields.add(field);
    names.set(key, fields);
  }
  return names;
}

async function loadFileBatch(tx: Tx, ctx: ImportViewer, id: string, op: FileOp) {
  const { tenantId } = ctx;
  const kind = await requireImportBatch(tx, ctx, id, op);
  if (kind === 'exit' || !registered(ctx, kind)) throw missing();
  const handler = ctx.kinds.get(kind);
  if (!handler.fileColumns) throw missing();
  const [batch] = rowsOf<Batch>(
    await tx.execute(sql`
      SELECT file_name AS "fileName", status, sheet_manifest AS manifest FROM exit_import_batches
      WHERE tenant_id=${tenantId} AND id=${id} AND purged_at IS NULL
      AND (expires_at IS NULL OR expires_at>now())`),
  );
  if (!batch?.manifest) throw missing();

  const done = ['completed', 'failed', 'stopped'];
  if (
    !done.includes(batch.status) &&
    !(op === 'source-file' && ['prechecked', 'queued', 'running'].includes(batch.status))
  )
    throw missing();

  return { batch, handler, columns: handler.fileColumns.bind(handler) };
}

async function generateFile(tx: Tx, bound: TenantRouteDeps, ctx: ImportViewer, id: string, op: FileOp) {
  const { tenantId } = ctx;
  const source = op === 'source-file';
  const { batch, handler, columns } = await loadFileBatch(tx, ctx, id, op);
  const view = await projectImportResults(tx, ctx, id, undefined, { file: true });
  const items = view.items.filter((row) => op !== 'error-file' || row.errors.length);
  if (!items.length) throw missing();
  const names = op === 'receipt-file' ? await overwriteNames(tx, bound, ctx, handler, id) : undefined;
  const hidden = handler.reasonText('FIELD_HIDDEN');
  const sheets = new Map<string, StatSheet>();
  let count = 0;
  for (const { sheet } of batch.manifest) {
    const projected = items.filter((row) => row.sheet === sheet);
    if (!projected.length) continue;
    const data = rowsOf<{ rows: ImportSourceRow[] | null }>(
      await tx.execute(sql`
        SELECT rows FROM import_sheet_chunks WHERE tenant_id=${tenantId} AND batch_id=${id} AND sheet=${sheet}`),
    );
    const raw = new Map(data.flatMap((c) => c.rows ?? []).map((row) => [row.rowNo, row.values]));
    const rows = projected.map((row) => {
      const values = raw.get(row.rowNo);
      if (!values || 'exit' in row) throw missing();
      return { ...row, values };
    });
    const cols = await columnPlan(tx, ctx, columns(sheet), op);
    // DEC-1537① 无列号时，本行和回滚归因按同一规则隐藏字段相关原因。
    function text(reason: string, column?: string | null) {
      if (column !== null && column !== undefined)
        return cols.visible.has(column) ? handler.reasonText(reason) : hidden;
      const rule = REASON_DISCLOSURE.get(reason);
      if (rule === 'file' || rule === 'reference' || fieldReasons.has(reason)) return hidden;
      return handler.reasonText(reason);
    }
    const output = new StatSheet();
    sheets.set(sheet, output);
    write(output, 1, [...headers[op], ...cols.headers]);
    let line = 1;
    for (const row of rows) {
      const { rowNo, errors, status, values, targetId, targetType, causeReason, causeColumn } = row;
      const cells = cols.letters.map((letter) => (cols.visible.has(letter) ? (values[letter] ?? '') : hidden));
      if (source) {
        write(output, rowNo, cells);
        continue;
      }
      const result = errors[0]?.reason === 'EMPLOYEE_GROUP_ROLLED_BACK' ? '回滚' : results[status]!;
      const reasons = errors.map((e) => text(e.reason, e.column));
      if (causeReason) reasons.push(text(causeReason, causeColumn));
      const reason = reasons.join('；');
      if (op === 'error-file') write(output, ++line, [result + '：' + reason, String(rowNo), ...cells]);
      else {
        const code = targetId && targetType ? await handler.targetCode?.(tx, ctx, targetType, targetId) : null;
        const fields = [...(names?.get(sheet + ':' + rowNo) ?? [])].join('、');
        write(output, ++line, [result, reason, String(rowNo), code ?? '', fields, ...cells]);
      }
    }
    count += rows.length;
  }
  if (count !== items.length) throw missing();
  const content = importWorkbook(sheets);
  const fileName = source ? batch.fileName.replace(/\.[^./\\]+$/, '') + '.xlsx' : '导入' + labels[op] + '.xlsx';
  if (currentAuditRequest()?.method !== 'HEAD') {
    await recordOperationLog(tx, {
      tenantId,
      actorUserId: ctx.userId,
      behavior: 'export',
      objectType: 'import',
      objectId: id,
      successCount: count,
      failureCount: 0,
      summary: `下载导入${labels[op]}（${count}行）`,
      attachment: { fileName },
      occurredAt: ctx.clock(),
    });
  }
  return { content, fileName };
}

export async function downloadImport(deps: TenantRouteDeps, actor: ImportViewer, id: string, op: FileOp) {
  const { tenantId } = actor;
  const { content, fileName } = await withTenant(
    deps.db,
    tenantId,
    async (tx) => {
      const bound = tenantDepsInTransaction(deps, tx);
      const ctx = { ...actor, authorize: bound.authorize };
      return generateFile(tx, bound, ctx, id, op);
    },
    { isolationLevel: 'repeatable read' },
  );
  return new Response(new Uint8Array(content), {
    headers: {
      'Content-Type': XLSX_CONTENT_TYPE,
      'Content-Disposition': attachmentHeader(fileName),
      'Cache-Control': 'no-store',
    },
  });
}
