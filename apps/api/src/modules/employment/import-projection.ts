import { clean } from '../analytics/stat-xlsx.js';
import { rowsOf } from './record-store.js';
import { AppError } from '../../errors.js';
import { getModuleViewableFieldsInTransaction } from '../permission/module-access.js';
import { errorCell, loadErrorFileRows, shownColumns } from './exit-import-file.js';
import { and, eq, sql, importRowResults as results, type Tx } from '@italent/db';
import type { ImportKindHandler } from './import-kind.js';
import { importColumnAccess, visibleReason } from './import-columns.js';
import { requireImportBatch } from './import-access.js';
import { importAuthority, type ImportObject, type ImportViewer, type Authority } from './import-authority.js';
import { sources, REASON_DISCLOSURE as rules, type GateSource } from './import-reasons.js';
export { rules as REASON_DISCLOSURE };
type Row = typeof results.$inferSelect;
type Read = (object: ImportObject) => Promise<Authority>;
type References = { referencesVisible?: (row: Row, column: string | null, read: Read) => Promise<boolean> };
type Viewer = {
  read: Read;
  object: (row: Row) => ImportObject;
  referencesVisible(row: Row, column: string | null): Promise<boolean>;
};
const changed = 'RESULT_SCOPE_CHANGED';
const masks = { transfer: 'TRANSFER_SCOPE_REQUIRED', regularization: 'REGULARIZATION_SCOPE_REQUIRED' } as const;
const person = ['employee', 'profile', 'education', 'hire'] as const;

async function gateVisible(viewer: Viewer, gate: keyof typeof masks, source?: string | null) {
  for (const object of Object.keys(sources) as GateSource[]) {
    if (sources[object] !== gate || (source && source !== object)) continue;
    const auth = await viewer.read(object);
    if (!auth.keyDomainAll) return false;
    if (object.endsWith('_assessment')) {
      const detailFields = ['id', 'assessmentName', 'assessmentDate'];
      if (!(await auth.scopePredicate({ detailFields }))) return false;
    }
  }
  return true;
}

const writtenThisBatch = (status: string) => ['succeeded', 'overwritten', 'succeeded_with_warning'].includes(status);
export function isOverwrite(status: string, decision: string | null) {
  return status === 'overwritten' || (writtenThisBatch(status) && decision === 'overwrite');
}

const written = (status: string) => status === 'already_done' || writtenThisBatch(status);
const failure = (reason: string) => ({
  status: 'failed',
  errors: [{ column: null, reason }],
  conflictKind: null,
  targetId: null,
  targetRevision: null,
  targetFingerprint: null,
});

async function projectRowResult(viewer: Viewer, row: Row) {
  const { sheet, rowNo, status, targetId, targetRevision, targetFingerprint } = row;
  const conflictKind = written(status) ? null : row.conflictKind;
  const errors = row.errors.map(({ column, reason }) => ({ column, reason }));
  const policies = errors.map((e) => rules.get(e.reason));
  if (conflictKind) policies.push(rules.get(conflictKind));
  const mask = (code: string, masked = false) => ({ masked, sheet, rowNo, ...failure(code) });
  // §8.0 新增行先判整类准入，不能让隐藏旧单、目标或组内失败改变结果。
  if (row.gateClass && !written(status) && (!policies.length || policies.some((rule) => rule !== 'file'))) {
    const gate = row.gateClass === 'transfer' ? 'transfer' : 'regularization';
    if (!(await gateVisible(viewer, gate))) return mask(masks[gate], true);
  }
  const old = !written(status) && policies.includes('old');
  if (targetId) {
    const auth = await viewer.read(viewer.object(row));
    if (!(await auth.scopePredicate({ id: targetId, access: old ? 'write' : 'read' })))
      return old ? mask(changed) : null;
  } else if (old || policies.includes('target')) return mask(changed);
  for (const rule of policies) {
    if (!rule || rule === 'hidden') return mask(changed);
    if (rule === 'transfer' || rule === 'regularization') {
      const source = row.gateSource as GateSource | null;
      if (!source || sources[source] !== rule) return mask(changed);
      if (!(await gateVisible(viewer, rule, source))) return mask(masks[rule]);
    }
    if (rule === 'person' || rule === 'namespace') {
      for (const object of rule === 'person' ? person : (['job_namespace'] as const))
        if (!(await viewer.read(object)).keyDomainAll) return mask(changed);
    }
  }
  for (const e of errors)
    if (rules.get(e.reason) === 'reference' && !(await viewer.referencesVisible(row, e.column)))
      e.reason = 'REF_NOT_FOUND';
  return { masked: false, sheet, rowNo, status, errors, conflictKind, targetId, targetRevision, targetFingerprint };
}

type Query = { offset?: number; limit?: number; status?: string; overwrites?: boolean };
type ReadQuery = Query & { totals?: boolean; conflictKind?: string; file?: boolean; trimReasons?: boolean };
const rollback = 'EMPLOYEE_GROUP_ROLLED_BACK';

// §8.0：只接受批次号，整批投影并解析跨页归因后，才能筛选、计数和切页。
export async function projectImportResults(
  tx: Tx,
  ctx: ImportViewer & References,
  batchId: string,
  object?: Viewer['object'],
  query: ReadQuery = {},
) {
  if (!object) {
    const kind = await requireImportBatch(tx, ctx, batchId, 'rows');
    if (kind === 'exit') return projectExit(tx, ctx, batchId, query);
    const handler = ctx.kinds.get(kind);
    if (!handler.object) throw new AppError('NOT_FOUND', '导入批次不存在');
    return projectRows(tx, ctx, batchId, handler.object, query, handler);
  }
  await requireImportBatch(tx, ctx, batchId, query.overwrites ? 'overwrites' : 'rows');
  return projectRows(tx, ctx, batchId, object, query);
}

async function projectRows(
  tx: Tx,
  ctx: ImportViewer & References,
  batchId: string,
  object: Viewer['object'],
  query: ReadQuery,
  handler?: ImportKindHandler,
) {
  const referencesVisible = ctx.referencesVisible ?? handler?.referencesVisible;
  const facts = await tx
    .select()
    .from(results)
    .where(and(eq(results.tenantId, ctx.tenantId), eq(results.batchId, batchId)))
    .orderBy(results.sheet, results.rowNo);
  const cache = new Map<ImportObject, Promise<Authority>>();
  const viewer: Viewer = {
    object,
    async referencesVisible(row, column) {
      // DEC-1456 仅引用解析把未登记视为不可见，已登记判据的异常继续上抛。
      let missing = false;
      const visible = await referencesVisible?.(row, column, async (key) => {
        if (ctx.authorities.has(key)) return viewer.read(key);
        missing = true;
        return { keyDomainAll: false, writeKeys: new Set<string>(), scopePredicate: async () => false };
      });
      return !missing && visible === true;
    },
    read(key) {
      if (!cache.has(key)) cache.set(key, importAuthority(tx, ctx, key, 'view'));
      return cache.get(key)!;
    },
  };
  const page = await projectFacts(viewer, facts, query);
  const columnsFor = query.trimReasons && handler ? importColumnAccess(tx, ctx, handler) : undefined;
  const items = [];
  for (const { fact, overwrite: _overwrite, origin, ...row } of page.items) {
    if (columnsFor && (row.errors.length || row.causeReason)) {
      const { visible } = await columnsFor(row.sheet);
      for (const error of row.errors) error.reason = visibleReason(visible, error.reason, error.column);
      if (row.causeReason) row.causeReason = visibleReason(visible, row.causeReason, origin?.column);
    }
    if (query.file || !row.conflictKind || !handler?.conflict) items.push(row);
    else {
      const { key, summary, overwriteFields } = await handler.conflict(tx, ctx, fact);
      items.push({ ...row, key, summary, overwriteFields, decision: fact.decision });
    }
  }
  return { ...page, items };
}

async function projectFacts(viewer: Viewer, facts: Row[], query: ReadQuery) {
  const projected = [];
  const reasons = new Map<string, Row['errors'][number]>();
  const groups = new Map<string, number>();
  for (const fact of facts) {
    const result = await projectRowResult(viewer, fact);
    if (!result) continue;
    const { masked, ...row } = result;
    const { sheet, rowNo, errors } = row;
    const group = fact.unitKey === null ? null : JSON.stringify([sheet, fact.unitKey]);
    const reason = errors[0];
    if (reason) reasons.set(`${sheet}:${rowNo}`, reason);
    // DEC-1457 事实按行号升序，取本次实际遮蔽的最小行号，不能从历史原因码反推。
    if (group && masked && !groups.has(group)) groups.set(group, rowNo);
    const overwrite = isOverwrite(row.status, fact.decision);
    // 已勾覆盖的同键旧单仍是待执行行，随组回滚时不能留下冲突计数和目标。
    const confirmed = row.conflictKind === 'ASSIGNMENT_EXISTS' && fact.decision === 'overwrite';
    const pending = row.status === 'pending' && !errors.length && (!row.conflictKind || confirmed);
    projected.push({ row, fact, group, cause: masked ? null : fact.causeRowNo, overwrite, pending });
  }
  const rows = projected
    .filter((item) => !query.overwrites || item.overwrite)
    .map(({ row, fact, group, cause, pending, overwrite }) => {
      const denied = group && groups.get(group);
      if (denied && (pending || row.errors[0]?.reason === rollback)) {
        row = { ...row, ...failure(rollback) };
        cause = denied;
      }
      const origin = cause ? reasons.get(`${row.sheet}:${cause}`) : undefined;
      // 下载要按投影后的归因列裁剪文案。行接口不增加列信息或目标类型。
      const file = query.file
        ? { causeColumn: origin?.column ?? null, targetType: row.targetId ? viewer.object(fact) : null }
        : {};
      return { ...row, causeReason: origin?.reason ?? null, ...file, fact, overwrite, origin };
    })
    .filter((row) => !query.conflictKind || row.conflictKind === query.conflictKind)
    .filter((row) => !query.status || row.status === query.status);
  const counts: Record<string, number> = {};
  let errorCount = 0;
  let overwrittenCount = 0;
  let conflictCount = 0;
  for (const row of rows) {
    const key = row.errors[0]?.reason === rollback ? 'rolledBack' : row.status;
    counts[key] = (counts[key] ?? 0) + 1;
    if (row.conflictKind) conflictCount++;
    errorCount += row.errors.length;
    if (row.overwrite) overwrittenCount++;
  }
  const start = query.offset ?? 0;
  const totals = query.totals ? { overwrittenCount, errorCount } : {};
  const items = rows.slice(start, start + (query.limit ?? rows.length));
  return { total: rows.length, counts, conflictCount, items, ...totals };
}

// DEC-1479②：错误文件重新编号，A 列不区分 failed 与 created_with_error。
async function projectExit(tx: Tx, ctx: ImportViewer, id: string, query: ReadQuery) {
  // DEC-1485：仅离职历史沿用整批行数、错误条数；明细仍受当前错误文件上限约束。
  const [batch] = rowsOf<{ total: number; errorCount: number; available: boolean }>(
    await tx.execute(sql`SELECT total,error_count AS "errorCount",
      (status IN ('completed','failed') AND error_count>0 AND purged_at IS NULL
       AND (expires_at IS NULL OR expires_at>now())) AS available
      FROM exit_import_batches WHERE tenant_id=${ctx.tenantId} AND id=${id} AND kind='exit'`),
  );
  if (!batch || (query.limit !== 0 && !batch.available)) throw new AppError('NOT_FOUND', '导入批次不存在');
  if (query.limit === 0) {
    const { total, errorCount } = batch;
    return { total, errorCount, counts: {} as Record<string, number>, conflictCount: 0, items: [] };
  }
  const shown = await shownColumns((object) => getModuleViewableFieldsInTransaction(ctx, ctx, object, tx));
  const rows = (await loadErrorFileRows(tx, ctx.tenantId, id))
    .map((row, i) => ({
      exit: true,
      sheet: '',
      rowNo: i + 2,
      // 清理可能让 CR 和 LF 相邻，须在清理后按 XML 1.0 §2.11 归一。
      ...failure(clean(errorCell(row, shown)).replace(/\r\n?/g, '\n')),
      causeReason: null,
    }))
    .filter((row) => !query.conflictKind && (!query.status || row.status === query.status));
  const start = query.offset ?? 0;
  const counts: Record<string, number> = { failed: rows.length };
  return {
    total: rows.length,
    counts,
    conflictCount: 0,
    items: rows.slice(start, start + (query.limit ?? rows.length)),
  };
}
