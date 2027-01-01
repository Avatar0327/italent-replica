/**
 * F-645 S1b-5b P2-4（DEC-1636）：提交人执行期间失去整租户范围后，批次先停下，走不到“键被占用”的判断，
 * 所以看不出哪个键被他看不见的人占着。用真实权限内核和真实执行循环，不换授权器。
 */
import { useTestDb } from '@italent/testkit';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { resolveOnboardRows } from '../../apps/api/src/modules/employment/onboard-resolve.js';
import { row, trace, type Cells } from './AC-IMP-ONB-precheck-support.js';
import { OK, STOPPED, workerWorld, type WorkerWorld } from './AC-IMP-ONB-worker-support.js';

const database = useTestDb();
let w: WorkerWorld;
beforeAll(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  w = await workerWorld(database().db);
});
afterAll(() => {
  vi.restoreAllMocks();
});

/** 四种行：工号、原系统编码各有“被占用”和“空闲”。 */
const KINDS = ['工号被占用', '工号空闲', '原系统编码被占用', '原系统编码空闲'] as const;
const cells = (kind: (typeof KINDS)[number], at: number): Cells =>
  ({
    工号被占用: { C: 'Taken' + at },
    工号空闲: { C: 'Free' + at },
    原系统编码被占用: { B: 'taken-src' + at },
    原系统编码空闲: { B: 'free-src' + at },
  })[kind];

/** 第一行没有问题，后面四行各一种，由 first 那种排在最前；占用者由管理员在预检之后另建。 */
async function arrange(at: number, first: number) {
  const order = KINDS.map((_, i) => KINDS[(first + i) % KINDS.length]!);
  const rows = [row(at), ...order.map((kind, i) => row(at + 1 + i, cells(kind, at)))];
  const batchId = await w.precheckRows(rows);
  const byCode = await w.employee('Taken' + at, w.orgId);
  const bySource = await w.employee('Holder' + at, w.orgId);
  await w.map({ ['taken-src' + at]: bySource });
  /** 提交人此刻按这四行的键能认出谁。 */
  const recognised = async () => {
    const found = await w.run((tx) => resolveOnboardRows(tx, w.ctx, rows.slice(1)));
    return Object.fromEntries(order.map((kind, i) => [kind, found[i]!.byCode ?? found[i]!.bySource ?? null]));
  };
  const occupied = { 工号被占用: byCode, 工号空闲: null, 原系统编码被占用: bySource, 原系统编码空闲: null };
  return { batchId, order, recognised, occupied };
}

/** 提交人读这一批的行结果。 */
async function read(batchId: string) {
  const options = { user: w.ctx.userId, tenant: w.ctx.tenantId };
  const response = await w.main.api.request('GET', `/api/tenant/imports/batches/${batchId}/rows`, options);
  return { status: response.status, body: (await response.json()) as { items?: Record<string, unknown>[] } };
}

/** 库里这一行除了行号和提交人自己填的内容（原系统编码、内容摘要）以外的全部列。 */
type Stored = Awaited<ReturnType<WorkerWorld['facts']>>['rows'][number];
const stored = ({ batchId: _b, rowNo: _n, unitKey: _u, sourceCode: _s, rowHash: _h, ...rest }: Stored) => rest;

it('AC-IMP-ONB 5b P2-4 失去整租户范围后：四种行的结果、读取内容、执行过程都一样，看不出哪个键被占用', async () => {
  const rounds: { sql: string[]; hidden: unknown; stored: unknown[]; items: unknown[] }[] = [];
  for (const [first, kind] of KINDS.entries()) {
    await w.allExcept();
    const at = 10 * (first + 1);
    const { batchId, order, recognised, occupied } = await arrange(at, first);
    expect(await recognised(), '收回范围之前认得出占用者').toEqual(occupied);
    await w.queue(batchId);
    const tried: number[] = [];
    w.hooks.before = async (rowNo) => void tried.push(rowNo);
    w.hooks.after = (_rowNo, tx) => w.take.scope(tx);
    const sql = await trace(database().db, () => w.drain(batchId));
    Object.assign(w.hooks, { before: undefined, after: undefined });
    expect(tried, `只试了“${kind}”这一行就停下`).toEqual([at, at + 1]);
    expect(Object.values(await recognised()), '占用者在范围外').toEqual([null, null, null, null]);

    const done = await w.results(batchId);
    expect(done).toMatchObject({ status: 'failed', lastError: 'SUBMITTER_FORBIDDEN', createdCount: 1 });
    expect(done.results).toEqual({ [at]: OK, ...Object.fromEntries(order.map((_, i) => [at + 1 + i, STOPPED])) });
    const hidden = await read(batchId);
    await w.allExcept();
    const { body } = await read(batchId);
    const items = body.items!.slice(1).map(({ rowNo: _rowNo, ...item }) => item);
    rounds.push({ sql, hidden, stored: done.raw.rows.slice(1).map(stored), items });
  }
  const [one, ...others] = rounds;
  // 每种行都当过一次“正在处理的那一行”：下发的 SQL 逐句相同，除第一行外没有建过人，也没登记过原系统编码
  for (const { sql } of others) expect(sql).toEqual(one!.sql);
  const inserts = (table: string) => one!.sql.filter((text) => new RegExp(`insert into ${table}\\b`).test(text)).length;
  expect([inserts('employment_employees'), inserts('employee_import_mappings')]).toEqual([1, 1]);
  // 失权时整批读不到；恢复范围后读到的和库里存的，四种行也都相同
  for (const { hidden } of rounds) {
    expect(hidden).toEqual({ status: 404, body: { error: { code: 'NOT_FOUND', message: '导入批次不存在' } } });
  }
  const stopped = { status: 'failed', errors: [{ column: null, reason: 'SUBMITTER_FORBIDDEN' }], targetId: null };
  expect(one!.items[0]).toMatchObject({ ...stopped, conflictKind: null, causeReason: null });
  expect(one!.stored[0]).toMatchObject(stopped);
  for (const item of rounds.flatMap((round) => round.items)) expect(item).toEqual(one!.items[0]);
  for (const item of rounds.flatMap((round) => round.stored)) expect(item).toEqual(one!.stored[0]);
});

it('AC-IMP-ONB 5b P2-4 对照：同样的布置不收权，被占用的两行各报冲突，空闲的两行写入', async () => {
  await w.allExcept();
  const { batchId, occupied } = await arrange(50, 0);
  const done = await w.execute(batchId);
  const conflict = (column: string) => `failed ${column} CONFLICT_APPEARED`;
  expect(done.results).toEqual({ 50: OK, 51: conflict('C'), 52: OK, 53: conflict('B'), 54: OK });
  expect([done.targets[51], done.targets[53]]).toEqual([occupied.工号被占用, occupied.原系统编码被占用]);
});
