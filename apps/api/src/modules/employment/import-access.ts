import { isUuid, sql, type Tx } from '@italent/db';
import { PERSONNEL_OBJECT } from '@italent/domain';
import { AppError } from '../../errors.js';
import { authorizeInTransaction, resolveModuleScopeInTransaction } from '../permission/module-access.js';
import { EMPLOYEE_OBJECT, EMPLOYMENT_OBJECT } from './context.js';
import { requireExitImportButton } from './exit-import-file.js';
import type { ImportViewer } from './import-authority.js';
import type { ImportKind, ImportReader } from './import-kind.js';
import { rowsOf } from './record-store.js';

type Operation =
  'rows' | 'overwrites' | 'source-file' | 'error-file' | 'receipt-file' | 'decisions' | 'execute' | 'retry';

// exit 保留内置处理器，按既有下载权限复核，不进入通用 worker 注册表。
async function authorizeExit(tx: Tx, ctx: ImportReader) {
  if (!(await ctx.authorize({ ...ctx, action: 'object.create', resource: EMPLOYMENT_OBJECT, fields: [] })))
    return false;
  await requireExitImportButton({ ...ctx, now: ctx.clock(), expectedRevision: 0, commandId: '' });
  for (const code of [EMPLOYEE_OBJECT, PERSONNEL_OBJECT]) {
    if (!(await resolveModuleScopeInTransaction(ctx, ctx, tx, code)).all) return false;
  }
  return true;
}

// DEC-1485：准入只取决于类型登记，不探测本批次有哪些行。
export function registered(ctx: ImportReader | ImportViewer, kind: ImportKind) {
  if (kind === 'exit') return true;
  const { object, readObjects } = ctx.kinds.get(kind);
  if (!('authorities' in ctx) || !object || !readObjects?.length) return false;
  return readObjects.every((key) => ctx.authorities.has(key));
}

export async function requireImportBatch(tx: Tx, ctx: ImportReader | ImportViewer, batchId: string, op: Operation) {
  const missing = new AppError('NOT_FOUND', '导入批次不存在');
  if (!isUuid(batchId)) throw missing;
  const { tenantId, userId, kinds } = ctx;
  const [batch] = rowsOf<{ kind: ImportKind; submittedBy: string }>(
    await tx.execute(sql`SELECT b.kind, b.submitted_by AS "submittedBy" FROM exit_import_batches b
      JOIN tenant_memberships m ON m.tenant_id=b.tenant_id AND m.user_id=${userId} AND m.status='active'
      WHERE b.tenant_id=${tenantId} AND b.id=${batchId}`),
  );
  if (!batch) throw missing;
  const { kind, submittedBy } = batch;
  if (kind !== 'exit' && !kinds.kinds().includes(kind)) throw missing;
  // DEC-1518：写入口及其回查在触发类型授权之前排除不支持的批次。
  if (op === 'decisions' || op === 'execute') {
    if (kind === 'exit' || !registered(ctx, kind)) throw missing;
  }
  const authorize = authorizeInTransaction(ctx.authorize, tx);
  try {
    const audit = op === 'overwrites' && (await authorize({ ...ctx, action: 'admin.audit_log' }));
    if (!audit && submittedBy !== userId) throw missing;
    if (kind === 'tenant') {
      if (!audit && !(await authorize({ ...ctx, action: 'admin.other_settings' }))) throw missing;
      if (!(await kinds.get(kind).canReadTenantResults?.(tx, { ...ctx, authorize }))) throw missing;
    } else if (!audit) {
      const allowed =
        kind === 'exit'
          ? await authorizeExit(tx, { ...ctx, authorize })
          : await kinds.get(kind).authorize({ tx, tenantId, submittedBy, batchId });
      if (!allowed) throw missing;
    }
    return kind;
  } catch (error) {
    // DEC-1485：准入时范围解析超限也无法证明可读，不能据此区分批次是否存在。
    if (
      error instanceof AppError &&
      (error.status === 403 || error.status === 404 || error.code === 'PAYLOAD_TOO_LARGE')
    )
      throw missing;
    throw error;
  }
}
