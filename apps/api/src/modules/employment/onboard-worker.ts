/**
 * F-645 S1b-5b 人员导入处理器：把单行写入（onboard-write.ts）接到通用执行循环（import-worker.ts）。
 * 一行一个事务，引用、冲突、文件内上级都在写入前重新判定，不信预检结论。
 * 接口路由、读取侧可选方法、两种审计登记与 server.ts 登记归第 6 片，做好之前不得开放（DEC-1633③）。
 */
import { and, eq, importSheetChunks, inArray, sql, type Tx } from '@italent/db';
import { ONBOARD_COLUMNS, ONBOARD_SHEET, tenantLocalDate } from '@italent/domain';
import { AppError } from '../../errors.js';
import type { ImportKindHandler, ImportReader, ImportSourceRow } from './import-kind.js';
import { ImportSubmitterForbidden, ImportUnitError } from './import-worker.js';
import { requireOnboardImportEntry } from './onboard-authority.js';
import { parseOnboardRows } from './onboard-import.js';
import { lowerCodes, managerServingOn, resolveReferences } from './onboard-resolve.js';
import { writeOnboardRow } from './onboard-write.js';
import { rowsOf } from './record-store.js';

export interface OnboardImportDeps extends Pick<ImportReader, 'authorize' | 'clock' | 'kinds'> {
  /** 处理器由各租户共用，时区按租户在本行事务里取。 */
  readonly timezone: (tx: Tx, tenantId: string) => Promise<string>;
}

type Batch = { readonly tenantId: string; readonly batchId: string };
type RowError = { column: string | null; reason: string };
/** 一行在暂存块里的位置，和它的上级在文件里的行号（含义同 parseOnboardRows）。 */
type Place = { chunkNo: number; at: number; managerRowNo?: number | null };
type FileIndex = { places: ReadonlyMap<number, Place>; left: Set<number>; idle: NodeJS.Timeout };

/** 与租约同长：被接管的旧执行者不会再来，靠它清掉。 */
const IDLE_MS = 5 * 60_000;

/** 文件内上级须看整份文件才认得出来，每批只整理一次。只留行号和位置，不留表格内容。 */
async function readPlaces(tx: Tx, { tenantId, batchId }: Batch, today: string): Promise<Map<number, Place>> {
  const chunks = rowsOf<{ chunk_no: number; rows: ImportSourceRow[] | null }>(
    await tx.execute(sql`SELECT chunk_no, rows FROM import_sheet_chunks
      WHERE tenant_id=${tenantId} AND batch_id=${batchId}::uuid AND sheet=${ONBOARD_SHEET} ORDER BY chunk_no`),
  );
  const source = chunks.flatMap(({ chunk_no: chunkNo, rows }) => {
    if (!rows) throw new Error('导入原始行已清理');
    return rows.map((row, at) => ({ row, chunkNo, at }));
  });
  if (!source.length) throw new Error('导入原始行缺失');
  const rows = source.map(({ row }) => row);
  const parsed = await parseOnboardRows(rows, today, (codes) => lowerCodes(tx, codes));
  return new Map(
    parsed.map(({ rowNo, managerRowNo }, i) => {
      const { chunkNo, at } = source[i]!;
      return [rowNo, { chunkNo, at, managerRowNo }];
    }),
  );
}

/** 各批的文件级对应关系：最后一行处理完、停批或系统错误时清掉，批次结束后不留在内存里。 */
function fileIndexes() {
  const batches = new Map<string, FileIndex>();
  const drop = (batchId: string) => {
    clearTimeout(batches.get(batchId)?.idle);
    batches.delete(batchId);
  };
  return {
    drop,
    async get(tx: Tx, batch: Batch, today: string): Promise<FileIndex> {
      const { tenantId, batchId } = batch;
      const known = batches.get(batchId);
      if (known) {
        known.idle.refresh();
        return known;
      }
      const places = await readPlaces(tx, batch, today);
      const pending = rowsOf<{ row_no: number }>(
        await tx.execute(sql`SELECT row_no FROM import_row_results
          WHERE tenant_id=${tenantId} AND batch_id=${batchId}::uuid AND status='pending'`),
      );
      const idle = setTimeout(() => batches.delete(batchId), IDLE_MS).unref();
      const index = { places, left: new Set(pending.map((row) => row.row_no)), idle };
      batches.set(batchId, index);
      return index;
    },
    done(batchId: string, rowNo: number) {
      const index = batches.get(batchId);
      index?.left.delete(rowNo);
      if (!index?.left.size) drop(batchId);
    },
  };
}

const resultRow = ({ tenantId, batchId }: Batch, rowNo: number) => sql`r.tenant_id=${tenantId}
  AND r.batch_id=${batchId}::uuid AND r.sheet=${ONBOARD_SHEET} AND r.row_no=${rowNo}`;

async function sourceRow(tx: Tx, { tenantId, batchId }: Batch, rowNo: number, place: Place | undefined) {
  const [found] = rowsOf<{ row: ImportSourceRow | null }>(
    await tx.execute(sql`SELECT rows->${place?.at ?? null}::int AS row FROM import_sheet_chunks
      WHERE tenant_id=${tenantId} AND batch_id=${batchId}::uuid AND sheet=${ONBOARD_SHEET}
        AND chunk_no=${place?.chunkNo ?? null}::int`),
  );
  if (found?.row?.rowNo !== rowNo) throw new Error('导入原始行与结果行对不上');
  return found.row;
}

/** 上级是文件里的另一行：只认那一行对应的人，不按工号另查，免得挂到后来占用同工号的人身上。 */
async function fileManager(tx: Tx, batch: Batch, rowNo: number, day: string | undefined) {
  const serving = managerServingOn(batch.tenantId, sql`p.id`, sql`${day ?? null}::date`);
  const [manager] = rowsOf<{ status: string; id: string | null; serving: boolean }>(
    await tx.execute(sql`SELECT r.status, p.id, ${serving} AS serving FROM import_row_results r
      LEFT JOIN employee_import_mappings m
        ON m.tenant_id=r.tenant_id AND m.batch_id=r.batch_id AND m.source_code=r.source_code
      CROSS JOIN LATERAL (SELECT COALESCE(m.employee_id, r.target_id) AS id) p
      WHERE ${resultRow(batch, rowNo)}`),
  );
  if (manager?.status === 'failed') return { reason: 'MANAGER_ROW_FAILED' };
  // 执行按层级取行，轮到下属时上级必已有结论
  if (!manager?.id || manager.status === 'pending') throw new Error('文件内上级行还没有结论');
  // DEC-1611④：上级建好之后仍可能被取消入职或改期
  return day && !manager.serving ? { reason: 'VALIDATION_FAILED' } : { id: manager.id };
}

async function writeRow(tx: Tx, ctx: ImportReader, batch: Batch, rowNo: number, { places }: FileIndex) {
  const [result] = rowsOf<{ conflict_kind: string | null }>(
    await tx.execute(sql`SELECT r.conflict_kind FROM import_row_results r WHERE ${resultRow(batch, rowNo)}`),
  );
  // 覆盖写入归第 6 片。预检命中过现有人员的行不能当成新增，按内部错误停下
  if (!result || result.conflict_kind !== null) throw new Error('覆盖行暂不支持执行');
  /** 失权后引用会查不到、占用者会看不见，所以记成这一行的错误之前先判一次权。 */
  const fail = async (errors: RowError[], targetId: string | null = null) => {
    await requireOnboardImportEntry(tx, ctx);
    await tx.execute(sql`UPDATE import_row_results r SET status='failed',
      errors=${JSON.stringify(errors)}::jsonb, target_id=${targetId}::uuid WHERE ${resultRow(batch, rowNo)}`);
  };

  const place = places.get(rowNo);
  const { values } = await sourceRow(tx, batch, rowNo, place);
  const { AB: _inFile, ...others } = values;
  const input = { rowNo, values: place?.managerRowNo ? others : values };
  const [row] = (await resolveReferences(tx, ctx, [input])).rows;
  const errors: RowError[] = [...row!.errors];
  if (place?.managerRowNo) {
    const manager = await fileManager(tx, batch, place.managerRowNo, row!.data?.entryDate);
    if (manager.id) row!.ids.directManagerId = manager.id;
    else errors.push({ column: 'AB', reason: manager.reason! });
  }
  if (errors.length) return fail(errors);
  // 预检是新增，现在看得见的人里已有同工号或同原系统编码：不覆盖、不另建。看不见的由写入时的唯一键拦下
  const taken = row!.byCode ?? row!.bySource;
  if (taken) return fail([{ column: row!.byCode ? 'C' : 'B', reason: 'CONFLICT_APPEARED' }], taken);
  await writeOnboardRow(tx, ctx, { id: batch.batchId }, row!);
}

/** DEC-1633②：只有这两种 409 是撞上别人正在办理，整行回滚、记系统错误、不自动重试。 */
const CONCURRENT = new Set<unknown>(['ORG_ADJUSTMENT_EXECUTING', 'BUSY']);

const reasonOf = (error: AppError) => (error.details as { reason?: unknown } | undefined)?.reason;
/** 提交人失权：没有权限，或已不是本租户有效成员。写入链上只查提交人的成员身份，不会指别的账号（设计 §8.2）。 */
const lostAccess = (error: AppError) => error.status === 403 || reasonOf(error) === 'NOT_A_MEMBER';

/** 到这里的普通 403 只来自对象权限与整租户范围的判定；缺字段写权是带列号的 ImportUnitError，只失败该行。 */
function rowFailure(error: unknown): unknown {
  if (!(error instanceof AppError) || error instanceof ImportUnitError) return error;
  if (lostAccess(error)) return new ImportSubmitterForbidden('提交人已失去导入权限');
  if (error.status === 409 && CONCURRENT.has(reasonOf(error)))
    return new ImportUnitError([{ column: null, reason: 'SYSTEM_ERROR' }]);
  return error;
}

export function onboardImportHandler(deps: OnboardImportDeps): ImportKindHandler {
  const { authorize, clock, kinds, timezone } = deps;
  const indexes = fileIndexes();
  /** 一行只取一次当前时刻，跨零点也按同一天判定。 */
  const reader = async (tx: Tx, tenantId: string, userId: string): Promise<ImportReader> => {
    const now = clock();
    return { tenantId, userId, timezone: await timezone(tx, tenantId), authorize, clock: () => now, kinds };
  };
  return {
    kind: 'onboard',
    columns: ONBOARD_COLUMNS.map(({ letter }) => letter),
    // 查重和文件内上级要看整份文件，解析与预检都是整批做（onboard-precheck.ts）
    parseRow: (row) => row,
    precheckUnit: () => Promise.reject(new Error('人员导入整批预检，不按单元调用')),
    async writeUnit({ tx, tenantId, batchId, submittedBy }, unit) {
      const [rowNo, ...more] = (unit as { rowNos: number[] }).rowNos;
      if (rowNo === undefined || more.length) throw new Error('人员导入一行一个单元');
      const batch = { tenantId, batchId };
      try {
        const ctx = await reader(tx, tenantId, submittedBy);
        const index = await indexes.get(tx, batch, tenantLocalDate(ctx.clock(), ctx.timezone));
        await writeRow(tx, ctx, batch, rowNo, index);
        indexes.done(batchId, rowNo);
      } catch (error) {
        const failure = rowFailure(error);
        if (failure instanceof AppError && failure.status < 500) indexes.done(batchId, rowNo);
        else indexes.drop(batchId);
        throw failure;
      }
    },
    async authorize({ tx, tenantId, submittedBy }) {
      try {
        await requireOnboardImportEntry(tx, await reader(tx, tenantId, submittedBy));
        return true;
      } catch (error) {
        if (error instanceof AppError && lostAccess(error)) return false;
        throw error;
      }
    },
    // 中文文案归第 6 片，随读取侧一起接
    reasonText: (reason) => reason,
    async purge(tx, tenantId, batchIds) {
      const { tenantId: tenant, batchId } = importSheetChunks;
      const due = and(eq(tenant, tenantId), inArray(batchId, [...batchIds]));
      await tx.update(importSheetChunks).set({ rows: null }).where(due);
    },
  };
}
