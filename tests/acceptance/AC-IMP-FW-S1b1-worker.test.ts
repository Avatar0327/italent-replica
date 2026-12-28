import { eq, exitImportBatches, importRowResults, sql, withTenant, type Tx } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import { drainImports } from '../../apps/api/src/modules/employment/exit-import-worker.js';
import * as reasons from '../../apps/api/src/modules/employment/import-reasons.js';
import * as worker from '../../apps/api/src/modules/employment/import-worker.js';
import { batchWorld, fakeKind } from './AC-IMP-FW-S27-support.js';

const database = useTestDb();
const hidden = '无查看权限，错误原因已隐藏';

it('AC-IMP-FW S1b-1 V9 隐藏文案仅在去除两端空白后全文匹配', () => {
  expect(reasons.FIELD_HIDDEN_TEXT).toBe(hidden);
  for (const value of [hidden, '　\n ' + hidden + '\n　']) expect(reasons.isHiddenFieldText(value)).toBe(true);
  for (const value of ['', null, undefined, ' ', hidden + '字', '含' + hidden + '的文本', hidden.slice(1)])
    expect(reasons.isHiddenFieldText(value)).toBe(false);
});

type Issue = { column: string; reason: string };
function rejectUnit(errors: Issue[]) {
  // 基线没有专用类型时，仍抛带同一清单的真实 4xx，验证旧执行器回滚后究竟保存了什么。
  if ('ImportUnitError' in worker) return new worker.ImportUnitError(errors);
  return Object.assign(new AppError('VALIDATION_FAILED', '合成业务拒绝'), { errors });
}

type Input = { rowNo: number; blockNo?: number; sheet?: string; unitKey?: string; status?: string };
type Unit = { sheet: string; rowNos: number[] };

async function execute(inputs: Input[], write?: (tx: Tx, unit: Unit, id: string) => Promise<void>) {
  const { db } = database();
  const { ctx, id } = await batchWorld(db, 'assignment');
  const { tenantId, kinds } = ctx;
  const calls: Unit[] = [];
  kinds.register(
    fakeKind('assignment', {
      async writeUnit({ tx }, raw) {
        const { sheet, rowNos } = raw as Unit;
        calls.push({ sheet, rowNos });
        await write?.(tx, { sheet, rowNos }, id);
      },
    }),
  );
  await withTenant(db, tenantId, async (tx) => {
    await tx.update(exitImportBatches).set({ total: inputs.length }).where(eq(exitImportBatches.id, id));
    await tx.insert(importRowResults).values(inputs.map((r) => ({ tenantId, batchId: id, sheet: 'A', ...r })));
  });
  expect(await drainImports(db, tenantId, kinds)).toEqual({ batches: 1 });
  return withTenant(db, tenantId, async (tx) => {
    const [batch] = await tx.select().from(exitImportBatches).where(eq(exitImportBatches.id, id));
    const rows = await tx
      .select()
      .from(importRowResults)
      .where(eq(importRowResults.batchId, id))
      .orderBy(importRowResults.sheet, importRowResults.rowNo);
    return { calls, batch, rows };
  });
}

it('AC-IMP-FW S1b-1 V10 两条列错误随单元回滚后写入每一待执行行，未知码归一，后续单元继续', async () => {
  const errors = [
    { column: 'B', reason: 'MANAGER_CYCLE' },
    { column: 'C', reason: 'UNREGISTERED' },
  ];
  const result = await execute(
    [
      { rowNo: 2, unitKey: '组' },
      { rowNo: 3, unitKey: '组' },
      { rowNo: 4, unitKey: '组', status: 'skipped' },
      { rowNo: 5 },
    ],
    async (tx, { rowNos }, id) => {
      if (rowNos[0] !== 2) return;
      await tx.execute(
        sql`UPDATE import_row_results SET source_code='合成写入' WHERE batch_id=${id} AND unit_key='组'`,
      );
      throw rejectUnit(errors);
    },
  );
  expect(result.calls.map((u) => u.rowNos)).toEqual([[2, 3], [5]]);
  const failed = {
    status: 'failed',
    sourceCode: null,
    errors: [errors[0], { column: 'C', reason: 'RESULT_SCOPE_CHANGED' }],
  };
  expect(result.rows).toMatchObject([
    failed,
    failed,
    { status: 'skipped', sourceCode: null, errors: [] },
    { status: 'succeeded', errors: [] },
  ]);
  expect(result.batch).toMatchObject({ status: 'completed', errorCount: 4, errorRowCount: 2, createdCount: 1 });
});

it('AC-IMP-FW S1b-1 V10 空清单按普通业务拒绝记一条错误', async () => {
  const result = await execute([{ rowNo: 2 }], async () => {
    throw rejectUnit([]);
  });
  expect(result.rows).toMatchObject([{ status: 'failed', errors: [{ column: null, reason: 'VALIDATION_FAILED' }] }]);
});

it('AC-IMP-FW S1b-1 V11 普通 AppError 不从 details 采纳列错误', async () => {
  const result = await execute([{ rowNo: 2 }], async () => {
    throw new AppError('FORBIDDEN', '合成拒绝', { errors: [{ column: 'C', reason: 'REQUIRED' }] });
  });
  expect(result.rows).toMatchObject([{ status: 'failed', errors: [{ column: null, reason: 'FORBIDDEN' }] }]);
});

it('AC-IMP-FW S1b-1 V12 先按 sheet，再按 block_no 和行号跨过 50 行分页，跨页组只写一次', async () => {
  const middle = Array.from({ length: 49 }, (_, i) => ({ rowNo: i + 4, blockNo: 2 }));
  const { calls, rows } = await execute([
    { sheet: 'B', rowNo: 1, blockNo: 1 },
    { rowNo: 2, blockNo: 4 },
    { rowNo: 3, blockNo: 3 },
    ...middle.map((row) => (row.rowNo === 52 ? { ...row, unitKey: '跨页' } : row)),
    { rowNo: 53, blockNo: 2, unitKey: '跨页' },
    { rowNo: 54, blockNo: 1 },
  ]);
  expect(rows.every((row) => row.status === 'succeeded')).toBe(true);
  const expected = [[54], ...middle.slice(0, 48).map(({ rowNo }) => [rowNo]), [52, 53], [3], [2]];
  expect(calls).toEqual([...expected.map((rowNos) => ({ sheet: 'A', rowNos })), { sheet: 'B', rowNos: [1] }]);
});

it('AC-IMP-FW S1b-1 V12 全部 block_no 为空仍按 sheet、行号执行，同组仅一次', async () => {
  const { calls } = await execute([
    { sheet: 'B', rowNo: 1 },
    { rowNo: 7, unitKey: '组' },
    { rowNo: 4 },
    { rowNo: 3, unitKey: '组' },
  ]);
  expect(calls).toEqual([
    { sheet: 'A', rowNos: [3, 7] },
    { sheet: 'A', rowNos: [4] },
    { sheet: 'B', rowNos: [1] },
  ]);
});
