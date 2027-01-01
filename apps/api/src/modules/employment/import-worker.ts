/**
 * F-645 §9.1 通用导入的执行步骤：执行循环 runImportBatch 留在 exit-import-worker.ts（离职与通用共用），
 * 这里把处理器（import-kind.ts）接成循环要的步骤：待执行单元取自 import_row_results（§9.3），逐单元事务写入。
 * 通用收尾只汇总计数、置终态；操作日志与完成通知归各处理器片与 S3b（§10），这里不写。
 */
import { sql, withTenant, type Db, type Tx } from '@italent/db';
import type { SQL } from 'drizzle-orm';
import { AppError } from '../../errors.js';
import { lockTenantInitGateShared } from '../../tenant-init-gate.js';
import type { ImportKindHandler } from './import-kind.js';
import { importReason, isImportReason, type ImportReason } from './import-reasons.js';
import { rowsOf } from './record-store.js';

export const LEASE = sql`interval '5 minutes'`;
export const RETAIN = sql`interval '15 days'`;
const PAGE = 50;

export interface ClaimedImportBatch {
  readonly id: string;
  readonly kind: string;
  readonly submittedBy: string;
  readonly attempts: number;
}

type PendingReason = Extract<ImportReason, 'SUBMITTER_FORBIDDEN' | 'SYSTEM_ERROR'>;
const rowErrors = (reason: ImportReason) => JSON.stringify([{ column: null, reason }]);

/**
 * 处理器抛出业务拒绝时，整单元回滚后把同一份原因记到每一待执行行。
 * DEC-1537① file 类、reference 类、REF_NOT_FOUND、FIELD_WRITE_FORBIDDEN、IGNORED_ON_OVERWRITE
 * 必须带列号，否则查看人只能看到隐藏文案。
 */
export class ImportUnitError extends AppError {
  constructor(readonly errors: readonly { column: string | null; reason: string }[]) {
    super('VALIDATION_FAILED', '导入单元校验失败');
  }
}

/** 写入途中发现提交人已失去导入权限：处理器抛出它停整批。普通 FORBIDDEN 不算，仍只失败该单元。 */
export class ImportSubmitterForbidden extends Error {}

export interface Closing {
  /** 收尾前把本批剩余的 pending 行统一记成这条行级错误（同一事务，且只有仍持有本次领取的执行者能记）。 */
  readonly pending?: { readonly column: null; readonly reason: PendingReason };
  /** 终态 failed 的原因（写 last_error）；缺省置 completed。 */
  readonly failed?: string;
}

/** 一个 kind 的执行步骤：runImportBatch 只管调度，行存在哪、单元怎么写、收尾写什么由 kind 提供。 */
export interface BatchSteps {
  beforeBatch?(): Promise<void> | undefined;
  hasPending(): Promise<boolean>;
  allowed(): Promise<boolean>;
  /** 执行一页待执行单元；已无待执行单元时返回 false。 */
  runPage(): Promise<boolean>;
  finish(closing?: Closing): Promise<void>;
}

/** DEC-1633①：领批复核不过与执行中途失权同一终态。离职导入不经过这里，仍记 completed。 */
const REVOKED: Closing = {
  pending: { column: null, reason: 'SUBMITTER_FORBIDDEN' },
  failed: 'SUBMITTER_FORBIDDEN',
};

/** 提交单元：同 sheet 同 unit_key 的行；unit_key 为空则一行一个单元。 */
interface Unit {
  readonly sheet: string;
  readonly key: string | null;
  readonly rowNo: number;
}

export function handlerSteps(
  db: Db,
  tenantId: string,
  batch: ClaimedImportBatch,
  handler: ImportKindHandler,
): BatchSteps {
  const context = (tx: Tx) => ({ tx, tenantId, batchId: batch.id, submittedBy: batch.submittedBy });
  const finish = (closing?: Closing) =>
    finishBatch(db, tenantId, batch, closing?.pending?.reason === 'SUBMITTER_FORBIDDEN' ? REVOKED : closing);
  return {
    hasPending: async () => (await pendingUnits(db, tenantId, batch.id)).length > 0,
    allowed: () => withTenant(db, tenantId, (tx) => handler.authorize(context(tx))),
    async runPage() {
      const units = await pendingUnits(db, tenantId, batch.id);
      for (const unit of units) {
        const write = (tx: Tx, rowNos: number[]) =>
          handler.writeUnit(context(tx), { sheet: unit.sheet, key: unit.key, rowNos });
        try {
          if (!(await runUnit(db, tenantId, batch, unit, write))) return false; // 已被接管：停手，收尾也会落空
        } catch (error) {
          if (!(error instanceof ImportSubmitterForbidden)) throw error;
          await finish(REVOKED); // 当前单元已整体回滚，仍是 pending，与剩余行一起记
          return false;
        }
      }
      return units.length > 0;
    },
    finish,
  };
}

async function pendingUnits(db: Db, tenantId: string, batchId: string): Promise<Unit[]> {
  const rows = await withTenant(db, tenantId, async (tx) =>
    rowsOf<{ sheet: string; row_no: number; unit_key: string | null }>(
      await tx.execute(sql`SELECT sheet, row_no, unit_key FROM import_row_results WHERE tenant_id=${tenantId}
        AND batch_id=${batchId}::uuid AND status='pending'
        ORDER BY sheet, block_no NULLS LAST, row_no LIMIT ${PAGE}`),
    ),
  );
  const seen = new Set<string>();
  return rows.flatMap(({ sheet, row_no: rowNo, unit_key: key }) => {
    if (key !== null && seen.has(`${sheet}\n${key}`)) return [];
    if (key !== null) seen.add(`${sheet}\n${key}`);
    return [{ sheet, key, rowNo }];
  });
}

const unitRows = (tenantId: string, batchId: string, unit: Unit): SQL =>
  sql`tenant_id=${tenantId} AND batch_id=${batchId}::uuid AND sheet=${unit.sheet} AND ${
    unit.key === null ? sql`unit_key IS NULL AND row_no=${unit.rowNo}` : sql`unit_key=${unit.key}`
  }`;

/** 只有仍持有本次领取（attempts 未变）的执行者能写：锁批次行复核，旧执行者不改接管者的批次、行与租约 */
const own = (tenantId: string, batch: ClaimedImportBatch) => sql`tenant_id=${tenantId} AND id=${batch.id}::uuid
  AND kind=${batch.kind} AND status='running' AND attempts=${batch.attempts}`;
const owned = async (tx: Tx, tenantId: string, batch: ClaimedImportBatch) =>
  rowsOf(await tx.execute(sql`SELECT id FROM exit_import_batches WHERE ${own(tenantId, batch)} FOR UPDATE`)).length > 0;

// §9.3 处理器也能直写同单元的历史终态行，核对整组，并确认写前锁定的行仍在。
async function checkUnitReasons(tx: Tx, allRows: SQL, rowNos: number[]) {
  const rows = rowsOf<{ row_no: number; errors: { reason: unknown }[]; conflict_kind: string | null }>(
    await tx.execute(sql`SELECT row_no, errors, conflict_kind FROM import_row_results WHERE ${allRows}`),
  );
  const present = new Set(rows.map((row) => row.row_no));
  if (rowNos.some((n) => !present.has(n))) throw new Error('导入单元结果行缺失');
  for (const row of rows) {
    const unknownConflict = row.conflict_kind !== null && !isImportReason(row.conflict_kind);
    if (unknownConflict || row.errors.some((error) => !isImportReason(error?.reason))) {
      throw new Error('未登记导入原因码');
    }
  }
}

/**
 * 一单元一个租户事务（§7.4、§11）：复核批次归属、锁住仍 pending 的行再写，写完同事务置行终态并续租。
 * 业务拒绝（4xx）整单元回滚后另开事务记该单元的行 failed；其余视为系统故障交给 runImportBatch 中止本轮。
 */
async function runUnit(
  db: Db,
  tenantId: string,
  batch: ClaimedImportBatch,
  unit: Unit,
  write: (tx: Tx, rowNos: number[]) => Promise<void>,
): Promise<boolean> {
  const allRows = unitRows(tenantId, batch.id, unit);
  const where = sql`${allRows} AND status='pending'`;
  try {
    return await withTenant(db, tenantId, async (tx) => {
      if (batch.kind === 'onboard' || batch.kind === 'tenant') await lockTenantInitGateShared(tx, tenantId);
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      if (!(await owned(tx, tenantId, batch))) return false;
      const rows = rowsOf<{ row_no: number }>(
        await tx.execute(sql`SELECT row_no FROM import_row_results WHERE ${where} ORDER BY row_no FOR UPDATE`),
      );
      if (!rows.length) return true; // 别的执行者已处理
      const rowNos = rows.map((row) => row.row_no);
      await write(tx, [...rowNos]);
      await checkUnitReasons(tx, allRows, rowNos);
      // 处理器已自行置终态的行（如 already_done）不动，其余记成功
      await tx.execute(sql`UPDATE import_row_results SET status='succeeded' WHERE ${where}`);
      await tx.execute(sql`UPDATE exit_import_batches SET lease_until=now() + ${LEASE} WHERE ${own(tenantId, batch)}`);
      return true;
    });
  } catch (error) {
    if (!(error instanceof AppError) || error.status >= 500) throw error;
    const errors =
      error instanceof ImportUnitError && error.errors.length
        ? JSON.stringify(error.errors.map(({ column, reason }) => ({ column, reason: importReason(reason) })))
        : rowErrors(importReason(error.code));
    return withTenant(db, tenantId, async (tx) => {
      if (!(await owned(tx, tenantId, batch))) return false;
      await tx.execute(sql`UPDATE import_row_results SET status='failed', errors=${errors}::jsonb WHERE ${where}`);
      return true;
    });
  }
}

/** 汇总计数、置 completed / failed、结束时间、15 天保留期、清租约，同一事务；租约已被接管则什么都不写。 */
async function finishBatch(db: Db, tenantId: string, batch: ClaimedImportBatch, closing: Closing = {}) {
  await withTenant(db, tenantId, async (tx) => {
    if (closing.pending) {
      if (!(await owned(tx, tenantId, batch))) return;
      const errors = rowErrors(closing.pending.reason);
      await tx.execute(sql`UPDATE import_row_results SET status='failed', errors=${errors}::jsonb
        WHERE tenant_id=${tenantId} AND batch_id=${batch.id}::uuid AND status='pending'`);
    }
    await tx.execute(sql`UPDATE exit_import_batches SET status=${closing.failed ? 'failed' : 'completed'},
      created_count=c.created, error_row_count=c.error_rows, error_count=c.errors, skipped_count=c.skipped,
      overwritten_count=c.overwritten, finished_at=now(), expires_at=now() + ${RETAIN}, lease_until=NULL,
      last_error=${closing.failed ?? null}, revision=revision+1
      FROM (SELECT count(*) FILTER (WHERE status IN ('succeeded','succeeded_with_warning')
            AND decision IS DISTINCT FROM 'overwrite') AS created,
          count(*) FILTER (WHERE status IN ('failed','succeeded_with_warning')) AS error_rows,
          COALESCE(sum(jsonb_array_length(errors)), 0) AS errors, count(*) FILTER (WHERE status='skipped') AS skipped,
          count(*) FILTER (WHERE status='overwritten' OR (decision='overwrite'
            AND status IN ('succeeded','succeeded_with_warning'))) AS overwritten
        FROM import_row_results WHERE tenant_id=${tenantId} AND batch_id=${batch.id}::uuid) c
      WHERE ${own(tenantId, batch)}`);
  });
}
