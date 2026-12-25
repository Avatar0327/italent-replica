import {
  afterTransactionCommit,
  and,
  eq,
  exitImportBatches,
  importRowResults,
  sql,
  type Db,
  type Tx,
} from '@italent/db';
import type { Context } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../../audit/record.js';
import { runCommand } from '../../commands.js';
import { AppError } from '../../errors.js';
import { auditActor } from '../../system-actor.js';
import { jsonBody, canonicalReceipt } from './context.js';
import { wakeImports } from './exit-import-worker.js';
import { requireImportBatch } from './import-access.js';
import type { ImportViewer } from './import-authority.js';
import { authorizeInTransaction } from '../permission/module-access.js';
import { projectImportResults } from './import-projection.js';
import type { ImportKindHandler } from './import-kind.js';

const choice = z.enum(['skip', 'overwrite']);
const revision = z.int().positive();
const item = z.strictObject({ sheet: z.string().min(1), rowNo: z.int().positive(), decision: choice });
const choices = z.strictObject({
  revision,
  decisions: z.array(item).refine((rows) => new Set(rows.map(key)).size === rows.length),
  fillRemaining: choice.optional(),
});
const submit = z.strictObject({ revision });
type Operation = 'decisions' | 'execute';
type Position = { sheet: string; rowNo: number };
function key(row: Position) {
  return JSON.stringify([row.sheet, row.rowNo]);
}
const invalid = () => new AppError('VALIDATION_FAILED', '导入请求不合法');

function parseBody(op: Operation, raw: unknown): z.infer<typeof choices> | z.infer<typeof submit> {
  const parsed = (op === 'decisions' ? choices : submit).safeParse(raw);
  if (!parsed.success) throw invalid();
  return parsed.data;
}

async function decide(
  tx: Tx,
  ctx: ImportViewer,
  id: string,
  handler: ImportKindHandler,
  body: z.infer<typeof choices>,
  now: Date,
) {
  const selected = new Map(body.decisions.map((row) => [key(row), row.decision]));
  const { tenantId, userId } = ctx;
  const view = await projectImportResults(tx, ctx, id, undefined, { status: 'pending' });
  const visible = new Set(view.items.filter((row) => row.conflictKind && !row.errors.length).map(key));
  if (body.decisions.some((row) => !visible.has(key(row)))) throw invalid();

  const rows = await tx
    .select()
    .from(importRowResults)
    .where(
      and(
        eq(importRowResults.tenantId, tenantId),
        eq(importRowResults.batchId, id),
        eq(importRowResults.status, 'pending'),
      ),
    );
  const changes: { sheet: string; n: number; decision: z.infer<typeof choice> }[] = [];
  const overwrites: typeof rows = [];
  const counts = { skip: 0, overwrite: 0 };
  for (const row of rows) {
    if (!row.conflictKind || row.errors.length) continue;
    const decision = selected.get(key(row)) ?? (row.decision ? undefined : body.fillRemaining);
    if (!decision) continue;
    // DEC-1509：只有批量跳过可以处理不可见的未决行。
    if (decision === 'overwrite') {
      if (!visible.has(key(row))) continue;
      overwrites.push(row);
    }
    counts[decision]++;
    changes.push({ sheet: row.sheet, n: row.rowNo, decision });
  }
  if (overwrites.length) {
    const allowed = await handler.canOverwrite?.(tx, ctx, overwrites);
    const permitted = new Set(allowed?.map(key));
    if (overwrites.some((row) => !permitted.has(key(row)))) throw new AppError('FORBIDDEN', '没有覆盖权限');
  }
  await tx.execute(sql`UPDATE import_row_results r
    SET decision=d.decision,decided_by=${userId},decided_at=${now.toISOString()}
    FROM jsonb_to_recordset(${JSON.stringify(changes)}::jsonb) AS d(sheet text,n integer,decision text)
    WHERE r.tenant_id=${tenantId} AND r.batch_id=${id} AND r.sheet=d.sheet AND r.row_no=d.n`);
  return counts;
}

export async function writeBatch(c: Context, db: Db, ctx: ImportViewer, id: string, op: Operation) {
  const { tenantId, userId, kinds } = ctx;
  // DEC-1518：只有结构校验通过的正文才能递归规范化并计算指纹。参数错误留到准入后再抛。
  const input = await jsonBody(c)
    .then((raw) => parseBody(op, raw))
    .catch((error: unknown) => {
      if (error instanceof AppError) return error;
      throw error;
    });
  let body: ReturnType<typeof parseBody>;
  let handler: ImportKindHandler;
  async function admit(tx: Tx) {
    const kind = await requireImportBatch(tx, ctx, id, op);
    if (input instanceof AppError) throw input;
    body = input;
    handler = kinds.get(kind);
  }
  const result = await runCommand(db, ctx, {
    id: c.req.header('Idempotency-Key'),
    voidRef: id,
    fingerprint: { id, op, body: input instanceof AppError ? null : canonicalReceipt(input) },
    guard: { before: admit, replayed: admit, conflicted: admit },
    async execute(tx, commandId) {
      const where = and(
        eq(exitImportBatches.tenantId, tenantId),
        eq(exitImportBatches.id, id),
        eq(exitImportBatches.kind, handler.kind),
        eq(exitImportBatches.submittedBy, userId),
      );
      const [batch] = await tx.select().from(exitImportBatches).where(where).for('update');
      if (!batch) throw new AppError('NOT_FOUND', '导入批次不存在');
      if (batch.revision !== body.revision) throw new AppError('REVISION_CONFLICT', '批次版本已变更');
      if (batch.status !== 'prechecked') throw new AppError('CONFLICT', '批次不在预检完成状态');
      const now = ctx.clock();
      if (!batch.precheckExpiresAt || batch.precheckExpiresAt <= now)
        throw new AppError('PRECHECK_EXPIRED', '预检已过期');
      const queued = op === 'execute';
      const status = queued ? 'queued' : 'prechecked';
      const revision = batch.revision + 1;
      let after;
      if ('decisions' in body) {
        const viewer = { ...ctx, authorize: authorizeInTransaction(ctx.authorize, tx) };
        after = await decide(tx, viewer, id, handler, body, now);
      } else {
        // §7.3 硬错误优先于冲突决定，既不阻断提交，也不能交给执行器。
        await tx.execute(sql`UPDATE import_row_results SET status='failed'
          WHERE tenant_id=${tenantId} AND batch_id=${id} AND status='pending' AND jsonb_array_length(errors)>0`);
        const pending = await tx
          .select({ n: importRowResults.rowNo })
          .from(importRowResults)
          .where(
            sql`tenant_id=${tenantId} AND batch_id=${id} AND status='pending'
            AND conflict_kind IS NOT NULL AND decision IS NULL`,
          )
          .limit(1);
        if (pending.length) throw new AppError('DECISIONS_INCOMPLETE', '仍有未决冲突行');
        await tx.execute(sql`UPDATE import_row_results SET status='skipped'
          WHERE tenant_id=${tenantId} AND batch_id=${id} AND status='pending' AND decision='skip'`);
        after = { status };
        afterTransactionCommit(tx, `import:${tenantId}:${id}`, async (db) => wakeImports(db, tenantId, kinds));
      }
      await tx.update(exitImportBatches).set({ status, revision }).where(where);
      await recordAudit(tx, {
        tenantId,
        actorUserId: auditActor(userId),
        commandId,
        occurredAt: now,
        action: queued ? 'import.batch.submitted' : 'import.batch.decisions',
        objectType: 'import-batch',
        objectId: id,
        before: null,
        after,
      });
      return { status: queued ? 202 : 200, body: { batchId: id, status, revision } };
    },
  });
  return c.json(canonicalReceipt(result.body), result.status);
}
