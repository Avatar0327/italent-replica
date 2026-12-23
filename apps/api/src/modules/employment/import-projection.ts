import { and, eq, importRowResults as results, type Tx } from '@italent/db';
import { requireImportBatch } from './import-access.js';
import { importAuthority, type ImportObject, type ImportViewer, type Authority } from './import-authority.js';
import { sources, REASON_DISCLOSURE as rules, type GateSource } from './import-reasons.js';
export { rules as REASON_DISCLOSURE };
type Row = typeof results.$inferSelect;
type Read = (object: ImportObject) => Promise<Authority>;
type References = { referencesVisible?: (row: Row, column: string | null, read: Read) => Promise<boolean> };
type Viewer = References & { read: Read; object: (row: Row) => ImportObject };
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

const written = (status: string) =>
  ['succeeded', 'overwritten', 'succeeded_with_warning', 'already_done'].includes(status);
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
  const mask = (code: string) => ({ sheet, rowNo, ...failure(code) });
  // §8.0 新增行先判整类准入，不能让隐藏旧单、目标或组内失败改变结果。
  if (row.gateClass && !written(status) && (!policies.length || policies.some((rule) => rule !== 'file'))) {
    const gate = row.gateClass === 'transfer' ? 'transfer' : 'regularization';
    if (!(await gateVisible(viewer, gate))) return mask(masks[gate]);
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
    if (rules.get(e.reason) === 'reference' && !(await viewer.referencesVisible?.(row, e.column, viewer.read)))
      e.reason = 'REF_NOT_FOUND';
  return { sheet, rowNo, status, errors, conflictKind, targetId, targetRevision, targetFingerprint };
}

type Query = { offset?: number; limit?: number; status?: string; overwrites?: boolean };
const rollback = 'EMPLOYEE_GROUP_ROLLED_BACK';

// §8.0：只接受批次号，整批投影并解析跨页归因后，才能筛选、计数和切页。
export async function projectImportResults(
  tx: Tx,
  ctx: ImportViewer & References,
  batchId: string,
  object: Viewer['object'],
  query: Query = {},
) {
  await requireImportBatch(tx, ctx, batchId, query.overwrites ? 'overwrites' : 'rows');
  const facts = await tx
    .select()
    .from(results)
    .where(and(eq(results.tenantId, ctx.tenantId), eq(results.batchId, batchId)))
    .orderBy(results.sheet, results.rowNo);
  const cache = new Map<ImportObject, Promise<Authority>>();
  const viewer: Viewer = {
    object,
    referencesVisible: ctx.referencesVisible,
    read(key) {
      if (!cache.has(key)) cache.set(key, importAuthority(tx, ctx, key, 'view'));
      return cache.get(key)!;
    },
  };
  const projected = [];
  const reasons = new Map<string, string>();
  const groups = new Map<string, number>();
  for (const fact of facts) {
    const row = await projectRowResult(viewer, fact);
    if (!row) continue;
    const { sheet, rowNo, errors } = row;
    const group = fact.unitKey && JSON.stringify([sheet, fact.unitKey]);
    const reason = errors[0]?.reason;
    if (reason) reasons.set(`${sheet}:${rowNo}`, reason);
    const denied = fact.gateClass && (reason === masks.transfer || reason === masks.regularization);
    if (group && denied && !groups.has(group)) groups.set(group, rowNo);
    const overwrite = row.status === 'overwritten' || (written(row.status) && fact.decision === 'overwrite');
    projected.push({ row, group, cause: denied ? null : fact.causeRowNo, overwrite });
  }
  const rows = projected
    .filter((item) => !query.overwrites || item.overwrite)
    .map(({ row, group, cause }) => {
      const denied = group && groups.get(group);
      if (denied && denied !== row.rowNo && (row.status === 'pending' || row.errors[0]?.reason === rollback)) {
        row = { ...row, ...failure(rollback) };
        cause ??= denied;
      }
      const causeReason = cause ? (reasons.get(`${row.sheet}:${cause}`) ?? null) : null;
      return { ...row, causeReason };
    })
    .filter((row) => !query.status || row.status === query.status);
  const counts: Record<string, number> = {};
  let conflictCount = 0;
  for (const row of rows) {
    const key = row.errors[0]?.reason === rollback ? 'rolledBack' : row.status;
    counts[key] = (counts[key] ?? 0) + 1;
    if (row.conflictKind) conflictCount++;
  }
  const start = query.offset ?? 0;
  return { total: rows.length, counts, conflictCount, items: rows.slice(start, start + (query.limit ?? rows.length)) };
}
