import { and, eq, importRowResults as results, type Tx } from '@italent/db';
import { requireImportBatch } from './import-access.js';
import { importAuthority, type ImportObject, type ImportViewer, type Authority } from './import-authority.js';

type Row = typeof results.$inferSelect;
type Viewer = { read: (object: ImportObject) => Promise<Authority>; object: (row: Row) => ImportObject };
const changed = 'RESULT_SCOPE_CHANGED';
const transfer = { sources: ['transfer_request'], mask: 'TRANSFER_SCOPE_REQUIRED' } as const;
const regularization = {
  sources: ['regularization_request', 'probation_assessment', 'regularization_assessment'],
  mask: 'REGULARIZATION_SCOPE_REQUIRED',
} as const;
const person = ['employee', 'profile', 'education', 'hire'] as const;
type Rule = 'plain' | 'old' | 'person' | 'namespace' | 'target' | typeof transfer | typeof regularization;
const rules = new Map<string, Rule>();
function register(rule: Rule, codes: string) {
  for (const code of codes.split(/\s+/)) rules.set(code, rule);
}
register(
  'plain',
  `REQUIRED TOO_LONG INVALID_FORMAT INVALID_DATE INVALID_EMAIL DATE_IN_FUTURE DUPLICATE_IN_FILE
  KIND_NOT_SUPPORTED SYSTEM_ERROR SUBMITTER_FORBIDDEN FIELD_WRITE_FORBIDDEN VALIDATION_FAILED
  EMPLOYEE_GROUP_ROLLED_BACK CHUNK_ROLLED_BACK IMPORT_SCOPE_REQUIRED RESULT_SCOPE_CHANGED
  REGULARIZATION_SCOPE_REQUIRED TRANSFER_SCOPE_REQUIRED REF_NOT_FOUND REF_AMBIGUOUS REF_DISABLED
  MANAGER_CYCLE MANAGER_ROW_FAILED PARENT_CYCLE IGNORED_ON_OVERWRITE NO_MANAGEMENT_UNIT
  MANAGEMENT_UNIT_REQUIRED FIELD_HIDDEN STAGE_BLOCKED_BY_DATA_ERRORS`,
);
register('old', 'PENDING_SAME_KEY APPROVED_NOT_EFFECTIVE ASSIGNMENT_EXISTS TARGET_AMBIGUOUS');
register('person', 'PERSON_EXISTS KEY_MISMATCH TARGET_LEFT LOGIN_BOUND_OTHER');
register('namespace', 'CODE_CONFLICT');
register('target', 'TARGET_CHANGED TARGET_GONE CONFLICT_APPEARED');
register(transfer, 'TRANSFER_IN_REVIEW TRANSFER_APPROVED_PENDING');
register(regularization, 'PROBATION_PROCESS_IN_REVIEW');
export const REASON_DISCLOSURE: ReadonlyMap<string, Rule> = rules;

async function gateVisible(viewer: Viewer, gate: typeof transfer | typeof regularization, source: string | null) {
  for (const object of gate.sources) {
    if (source && source !== object) continue;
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
  const visible = targetId && (await (await viewer.read(viewer.object(row))).scopePredicate({ id: targetId }));
  const errors = row.errors.map(({ column, reason }) => ({ column, reason }));
  const codes = errors.map((e) => e.reason);
  if (conflictKind) codes.push(conflictKind);
  const policies = codes.map((code) => rules.get(code));
  // 同键旧单是冲突证据；已落库的 ID 则是行目标本身。
  if (targetId && !visible && (written(status) || !policies.includes('old'))) return null;
  const mask = (code: string) => ({ sheet, rowNo, ...failure(code) });
  for (const rule of policies) {
    if (!rule) return mask(changed);
    if (typeof rule === 'object') {
      if (!rule.sources.some((s) => s === row.gateSource)) return mask(changed);
      if (!(await gateVisible(viewer, rule, row.gateSource))) return mask(rule.mask);
    }
    if ((rule === 'old' || rule === 'target') && !visible) return mask(changed);
    if (rule === 'person' || rule === 'namespace') {
      for (const object of rule === 'person' ? person : (['job_namespace'] as const))
        if (!(await viewer.read(object)).keyDomainAll) return mask(changed);
    }
  }
  if (row.gateClass && !written(status) && !row.gateSource && !codes.length) {
    const gate = row.gateClass === 'transfer' ? transfer : regularization;
    if (!(await gateVisible(viewer, gate, null))) return mask(gate.mask);
  }
  return { sheet, rowNo, status, errors, conflictKind, targetId, targetRevision, targetFingerprint };
}

type Query = { offset?: number; limit?: number; status?: string; overwrites?: boolean };
const rollback = 'EMPLOYEE_GROUP_ROLLED_BACK';

// §8.0：只接受批次号，整批投影并解析跨页归因后，才能筛选、计数和切页。
export async function projectImportResults(
  tx: Tx,
  ctx: ImportViewer,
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
    if (group && fact.gateClass && (reason === transfer.mask || reason === regularization.mask))
      groups.set(group, rowNo);
    projected.push({ row, group, cause: fact.causeRowNo });
  }
  const rows = projected
    .map(({ row, group, cause }) => {
      const denied = group && groups.get(group);
      if (denied && denied !== row.rowNo && (row.status === 'pending' || row.errors[0]?.reason === rollback)) {
        row = { ...row, ...failure(rollback) };
        cause ??= denied;
      }
      const causeReason = cause ? (reasons.get(`${row.sheet}:${cause}`) ?? null) : null;
      return { ...row, causeReason };
    })
    .filter((row) => !query.overwrites || row.status === 'overwritten')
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
