/**
 * F-645 人员导入预检落批次（设计 §6.4、§7.3、§9.3，DEC-1614）。第 6 片的接口在 runCommand 里直接调用，
 * 本文件不开事务、不写人员数据。
 */
import { createHash } from 'node:crypto';
import { exitImportBatches, importRowResults, importSheetChunks, type Tx } from '@italent/db';
import { ONBOARD_COLUMNS, ONBOARD_SHEET } from '@italent/domain';
import { recordAudit } from '../../audit/record.js';
import { auditActor } from '../../system-actor.js';
import type { ImportViewer } from './import-authority.js';
import type { ImportSourceRow } from './import-kind.js';
import { requireOnboardImportEntry } from './onboard-authority.js';
import { cleanOnboardCell } from './onboard-import.js';
import type { ResolvedOnboardRow } from './onboard-resolve.js';
import { classifyOnboardRows, type OnboardVerdict } from './onboard-verdict.js';

const CHUNK = 500;
const GROUP = 200;
const PRECHECK_TTL = 24 * 3600 * 1000;

export type OnboardPrecheck = {
  batchId: string;
  total: number;
  errorRowCount: number;
  conflictCount: number;
  createCount: number;
};

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** 整行内容的摘要：按模板列序，不含行号；没有这一格记 null，与空串不同。改文件续跑用它判断本行有没有改过。 */
export function onboardRowHash(values: Readonly<Record<string, string>>): string {
  return digest(
    ONBOARD_COLUMNS.map(({ letter }) => [
      letter,
      Object.hasOwn(values, letter) ? cleanOnboardCell(values[letter]!).trim() : null,
    ]),
  );
}

/**
 * 本行最终实际采用的引用的摘要（DEC-1617）：文件没改而编码改指另一对象，或职位、职务带出的引用变了，都会变。
 * 文件内上级用其原系统编码，插行不影响。
 */
export function onboardRefsHash(
  ids: ResolvedOnboardRow['ids'],
  managerSource: string | null,
  derived: ResolvedOnboardRow['derived'] = {},
): string {
  const { departmentId, positionId, levelId, employmentType, directManagerId } = ids;
  const postId = ids.postId ?? derived.postId;
  const refs = [departmentId, positionId, postId, levelId, employmentType, directManagerId, managerSource];
  return digest([...refs, derived.sequenceId].map((ref) => ref ?? null));
}

/** 去掉首尾空白的引用键，与解析、文件内查重、映射匹配同一个值；带空白的原文留在原始行表（DEC-1617）。 */
const sourceCodeOf = (row: ImportSourceRow) => cleanOnboardCell(row.values.B ?? '').trim() || null;

/** §9.3 一行的预检结果。有硬错误直接记失败（DEC-1614），冲突行不带默认决定。 */
function rowResult(row: ImportSourceRow, verdict: OnboardVerdict, managerSource: string | null) {
  return {
    sheet: ONBOARD_SHEET,
    stage: ONBOARD_SHEET,
    rowNo: row.rowNo,
    unitKey: String(row.rowNo),
    // 执行器按块号取行，上级所在块在先；层数排不出来的行已经失败，不会被取到。
    blockNo: verdict.level === null ? null : verdict.level + 1,
    sourceCode: sourceCodeOf(row),
    rowHash: onboardRowHash(row.values),
    resolvedRefsHash: onboardRefsHash(verdict.ids, managerSource, verdict.derived),
    status: verdict.outcome === 'failed' ? 'failed' : 'pending',
    conflictKind: verdict.outcome === 'overwrite' ? 'PERSON_EXISTS' : null,
    targetId: verdict.targetId,
    targetRevision: verdict.targetRevision,
    targetFingerprint: verdict.fingerprint,
    errors: verdict.errors,
  };
}

type BatchKey = { tenantId: string; batchId: string };

async function saveRows(tx: Tx, key: BatchKey, rows: ImportSourceRow[], verdicts: OnboardVerdict[]) {
  for (let at = 0; at < rows.length; at += CHUNK) {
    const chunk = rows.slice(at, at + CHUNK).map(({ rowNo, values }) => ({
      rowNo,
      values: Object.fromEntries(Object.entries(values).map(([letter, text]) => [letter, cleanOnboardCell(text)])),
    }));
    const place = { sheet: ONBOARD_SHEET, chunkNo: at / CHUNK + 1, rowCount: chunk.length };
    await tx.insert(importSheetChunks).values({ ...key, ...place, rows: chunk });
  }
  const sources = new Map(rows.map((row) => [row.rowNo, sourceCodeOf(row)]));
  const results = rows.map((row, i) => {
    const verdict = verdicts[i]!;
    return { ...key, ...rowResult(row, verdict, sources.get(verdict.managerRowNo ?? 0) ?? null) };
  });
  for (let at = 0; at < results.length; at += GROUP)
    await tx.insert(importRowResults).values(results.slice(at, at + GROUP));
}

/**
 * 入口总判 → 解析与分类 → 写批次、原始行、行结果和审计，次序不能换：入口不通过时不读业务表，
 * 也不因文件内容先报别的错，否则能从差别里探出范围外有没有人占用（S-16、S-29）。
 */
export async function precheckOnboardBatch(
  tx: Tx,
  ctx: ImportViewer,
  commandId: string,
  file: { fileName: string; rows: unknown },
): Promise<OnboardPrecheck> {
  // 入口、分类和过期时间用同一时刻，跨零点时不会按两天判。
  const now = ctx.clock();
  const reader: ImportViewer = { ...ctx, clock: () => now };
  await requireOnboardImportEntry(tx, reader);
  const verdicts = await classifyOnboardRows(tx, reader, file.rows);
  // 行数和格式已在分类里校验过，结果与输入同序。
  const rows = file.rows as ImportSourceRow[];
  const count = (outcome: OnboardVerdict['outcome']) => verdicts.filter((v) => v.outcome === outcome).length;
  const counts = {
    total: rows.length,
    errorRowCount: count('failed'),
    conflictCount: count('overwrite'),
    createCount: count('create'),
  };
  const { tenantId, userId } = ctx;
  const [batch] = await tx
    .insert(exitImportBatches)
    .values({
      tenantId,
      commandId,
      submittedBy: userId,
      kind: 'onboard',
      status: 'prechecked',
      fileName: file.fileName,
      fileHash: digest(rows.map(({ values }) => onboardRowHash(values))),
      sheetManifest: [{ sheet: ONBOARD_SHEET, chunks: Math.ceil(rows.length / CHUNK), rows: rows.length }],
      // 预检错误数由读取侧按行投影，批次上的错误数列只由执行器收尾写，这里不重复累计。
      total: counts.total,
      conflictCount: counts.conflictCount,
      precheckExpiresAt: new Date(now.getTime() + PRECHECK_TTL),
    })
    .returning({ id: exitImportBatches.id });
  const batchId = batch!.id;
  await saveRows(tx, { tenantId, batchId }, rows, verdicts);
  await recordAudit(tx, {
    tenantId,
    actorUserId: auditActor(userId),
    commandId,
    occurredAt: now,
    action: 'import.batch.precheck',
    objectType: 'import-batch',
    objectId: batchId,
    before: null,
    after: { ...counts, fileName: file.fileName },
  });
  return { batchId, ...counts };
}
