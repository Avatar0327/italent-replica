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
import { requireOnboardImportEntry, requireOnboardRowObjects } from './onboard-authority.js';
import { parseOnboardRows } from './onboard-import.js';
import { onboardRefsHash } from './onboard-precheck.js';
import { employeeVisibility, lowerCodes, managerServingOn, resolveReferences } from './onboard-resolve.js';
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
type ManagerRow = { status: string; id: string | null; source: string | null; visible: boolean; serving: boolean };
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

/** 一次领取一把键：接管后领取次数变了，不会用到旧执行者整理的对应关系。 */
async function claimKey(tx: Tx, { tenantId, batchId }: Batch): Promise<string> {
  const [claim] = rowsOf<{ attempts: number }>(
    await tx.execute(sql`SELECT attempts FROM exit_import_batches WHERE tenant_id=${tenantId} AND id=${batchId}::uuid`),
  );
  return `${tenantId}:${batchId}:${claim!.attempts}`;
}

/** 各批的文件级对应关系：最后一行处理完、停批或系统错误时清掉，批次结束后不留在内存里。 */
function fileIndexes() {
  const claims = new Map<string, FileIndex>();
  const drop = (key: string) => {
    clearTimeout(claims.get(key)?.idle);
    claims.delete(key);
  };
  return {
    drop,
    async get(tx: Tx, key: string, batch: Batch, today: string): Promise<FileIndex> {
      const { tenantId, batchId } = batch;
      const known = claims.get(key);
      if (known) {
        known.idle.refresh();
        return known;
      }
      const places = await readPlaces(tx, batch, today);
      const pending = rowsOf<{ row_no: number }>(
        await tx.execute(sql`SELECT row_no FROM import_row_results
          WHERE tenant_id=${tenantId} AND batch_id=${batchId}::uuid AND status='pending'`),
      );
      const idle = setTimeout(() => claims.delete(key), IDLE_MS).unref();
      const index = { places, left: new Set(pending.map((row) => row.row_no)), idle };
      claims.set(key, index);
      return index;
    },
    done(key: string, rowNo: number) {
      const index = claims.get(key);
      index?.left.delete(rowNo);
      if (!index?.left.size) drop(key);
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
async function fileManager(tx: Tx, ctx: ImportReader, batch: Batch, rowNo: number, day?: string) {
  const serving = managerServingOn(batch.tenantId, sql`p.id`, sql`${day ?? null}::date`);
  const visibility = await employeeVisibility(tx, ctx, tenantLocalDate(ctx.clock(), ctx.timezone));
  const visible = visibility?.(sql`p.id`) ?? sql`false`;
  const [manager] = rowsOf<ManagerRow>(
    await tx.execute(sql`SELECT r.status, p.id, r.source_code AS source, ${visible} AS visible, ${serving} AS serving
      FROM import_row_results r
      LEFT JOIN employee_import_mappings m
        ON m.tenant_id=r.tenant_id AND m.batch_id=r.batch_id AND m.source_code=r.source_code
      CROSS JOIN LATERAL (SELECT COALESCE(m.employee_id, r.target_id) AS id) p
      WHERE ${resultRow(batch, rowNo)}`),
  );
  if (manager?.status === 'failed') return { reason: 'MANAGER_ROW_FAILED' };
  // 执行按层级取行，轮到下属时上级必已有结论
  if (!manager?.id || manager.status === 'pending') throw new Error('文件内上级行还没有结论');
  // DEC-1624⑤：跳过的上级是库内已有人员，与文件外引用同一口径。先判范围，看不见的人不露出在职状态
  if (day && manager.status === 'skipped' && !manager.visible) return { reason: 'REF_NOT_FOUND' };
  // DEC-1611④：上级建好之后仍可能被取消入职或改期
  return day && !manager.serving ? { reason: 'VALIDATION_FAILED' } : { id: manager.id, source: manager.source };
}

async function writeRow(tx: Tx, ctx: ImportReader, batch: Batch, rowNo: number, { places }: FileIndex) {
  const [result] = rowsOf<{ conflict_kind: string | null }>(
    await tx.execute(sql`SELECT r.conflict_kind FROM import_row_results r WHERE ${resultRow(batch, rowNo)}`),
  );
  // 覆盖写入归第 6 片。预检命中过现有人员的行不能当成新增，按内部错误停下
  if (!result || result.conflict_kind !== null) throw new Error('覆盖行暂不支持执行');
  const place = places.get(rowNo);
  const { values } = await sourceRow(tx, batch, rowNo, place);
  const { AB: _inFile, ...others } = values;
  const input = { rowNo, values: place?.managerRowNo ? others : values };
  const [row] = (await resolveReferences(tx, ctx, [input])).rows;
  /** 失权后引用会查不到、占用者会看不见，所以记成这一行的错误之前先判一次权。 */
  const fail = async (errors: RowError[], targetId: string | null = null) => {
    await requireOnboardRowObjects(tx, ctx, row!);
    await tx.execute(sql`UPDATE import_row_results r SET status='failed',
      errors=${JSON.stringify(errors)}::jsonb, target_id=${targetId}::uuid WHERE ${resultRow(batch, rowNo)}`);
  };
  const errors: RowError[] = [...row!.errors];
  const managerRowNo = place?.managerRowNo;
  const manager = managerRowNo ? await fileManager(tx, ctx, batch, managerRowNo, row!.data?.entryDate) : null;
  if (manager?.reason) errors.push({ column: 'AB', reason: manager.reason });
  // 口径同预检：文件内上级只记原系统编码，所以在补上他的 ID 之前算
  const refsHash = onboardRefsHash(row!.ids, manager?.source ?? null, row!.derived);
  if (manager?.id) row!.ids.directManagerId = manager.id;
  if (errors.length) return fail(errors);
  // 预检是新增，现在看得见的人里已有同工号或同原系统编码：不覆盖、不另建。看不见的由写入时的唯一键拦下
  const taken = row!.byCode ?? row!.bySource;
  if (taken) return fail([{ column: row!.byCode ? 'C' : 'B', reason: 'CONFLICT_APPEARED' }], taken);
  await writeOnboardRow(tx, ctx, { id: batch.batchId }, row!);
  // DEC-1624②：随本行成功改成实际采用的引用
  await tx.execute(
    sql`UPDATE import_row_results r SET resolved_refs_hash=${refsHash} WHERE ${resultRow(batch, rowNo)}`,
  );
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
      const key = await claimKey(tx, batch);
      try {
        const ctx = await reader(tx, tenantId, submittedBy);
        const index = await indexes.get(tx, key, batch, tenantLocalDate(ctx.clock(), ctx.timezone));
        await writeRow(tx, ctx, batch, rowNo, index);
        indexes.done(key, rowNo);
      } catch (error) {
        const failure = rowFailure(error);
        if (failure instanceof AppError && failure.status < 500) indexes.done(key, rowNo);
        else indexes.drop(key);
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
