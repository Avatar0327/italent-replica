/** F-645 S1b-5b 人员导入：中断后接管（C3）、提交人失权停整批（C4）。每例各用一个租户，收权后不还原。 */
import { sql, type Db, type Tx } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handlerSteps } from '../../apps/api/src/modules/employment/import-worker.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { row } from './AC-IMP-ONB-precheck-support.js';
import { crashAt, OK, STOPPED, workerWorld, type WorkerWorld } from './AC-IMP-ONB-worker-support.js';

const database = useTestDb();
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** 停批的共同结果：批次失败并写明原因，租约清掉，剩余行没有留下人员。 */
async function expectStopped(w: WorkerWorld, batchId: string, created: number[], stopped: number[]) {
  const done = await w.results(batchId);
  const expected = [...created.map((n) => [n, OK]), ...stopped.map((n) => [n, STOPPED])];
  expect(done.results).toEqual(Object.fromEntries(expected));
  expect(done).toMatchObject({ status: 'failed', lastError: 'SUBMITTER_FORBIDDEN' });
  expect(done).toMatchObject({ createdCount: created.length, errorRowCount: stopped.length });
  expect(done.raw.batch.leaseUntil).toBeNull();
  for (const n of created) expect(await w.find('C' + n)).toMatchObject({ sources: ['src' + n] });
  for (const n of stopped) expect(await w.find('C' + n)).toBeNull();
  expect(Object.values(done.targets).filter(Boolean)).toEqual([]);
}

it('AC-IMP-ONB 5b C3 P-11 一行提交后中断：新执行者接着做，不重复建人；旧执行者回来什么都不改', async () => {
  const w = await workerWorld(database().db);
  const batchId = await w.precheckRows([row(2), row(3, { AB: 'C2' }), row(4, { AB: 'C3' })]);
  w.hooks.before = crashAt(3);
  const first = await w.execute(batchId);
  expect(first.results).toEqual({ 2: OK, 3: 'pending', 4: 'pending' });
  const kept = await w.idOf('C2');
  expect(first).toMatchObject({ status: 'running', attempts: 1 });

  const claimed = { id: batchId, kind: 'onboard', submittedBy: w.ctx.userId, attempts: 1 };
  const stale = handlerSteps(database().db, w.ctx.tenantId, claimed, w.main.wrapped);
  const staleChangesNothing = async () => {
    const before = [await w.snapshot(), await w.facts(batchId)];
    expect(await stale.runPage()).toBe(false);
    await stale.finish({ pending: { column: null, reason: 'SUBMITTER_FORBIDDEN' } });
    await stale.finish();
    expect([await w.snapshot(), await w.facts(batchId)]).toEqual(before);
  };
  // 接管者还在做的时候，旧执行者回来
  w.hooks.before = crashAt(4);
  await expect(w.takeOver(batchId)).rejects.toThrow('模拟中断');
  expect((await w.results(batchId)).results).toEqual({ 2: OK, 3: OK, 4: 'pending' });
  w.hooks.before = undefined;
  await staleChangesNothing();

  const done = await w.takeOver(batchId);
  expect(done.results).toEqual({ 2: OK, 3: OK, 4: OK });
  expect(done).toMatchObject({ status: 'completed', attempts: 3, createdCount: 3, errorRowCount: 0 });
  expect(await w.idOf('C2')).toBe(kept);
  expect([await w.manager('C3'), await w.manager('C4')]).toEqual([kept, await w.idOf('C3')]);
  // 批次已经收尾之后再回来
  expect(await stale.runPage()).toBe(false);
  await stale.finish({ pending: { column: null, reason: 'SUBMITTER_FORBIDDEN' } });
  expect(await w.results(batchId)).toEqual(done);
});

const FIVE = [row(2), row(3), row(4), row(5), row(6)];

it.each([
  ['对象权限', 'object'],
  ['功能按钮', 'button'],
  ['整租户范围', 'scope'],
] as const)('AC-IMP-ONB 5b C4 S-10 领批前收回%s：一行都不写，批次 failed', async (_name, kind) => {
  const w = await workerWorld(database().db);
  const batchId = await w.precheckRows(FIVE);
  await w.queue(batchId);
  const before = await w.snapshot();
  w.hooks.claim = (tx) => w.take[kind](tx);
  await w.drain(batchId);
  expect(await w.snapshot()).toEqual(before);
  await expectStopped(w, batchId, [], [2, 3, 4, 5, 6]);
});

it.each([
  ['对象权限', 'object'],
  ['功能按钮', 'button'],
  ['整租户范围', 'scope'],
] as const)('AC-IMP-ONB 5b C4 S-10 处理两行后收回%s：已成功的留着，其余零写入', async (_name, kind) => {
  const w = await workerWorld(database().db);
  const batchId = await w.precheckRows(FIVE);
  const tried: number[] = [];
  w.hooks.before = (rowNo) => void tried.push(rowNo);
  w.hooks.after = (rowNo, tx) => (rowNo === 3 ? w.take[kind](tx) : undefined);
  await w.execute(batchId);
  await expectStopped(w, batchId, [2, 3], [4, 5, 6]);
  expect(tried, '停下以后不再逐行去试').toEqual([2, 3, 4]);
});

it.each([
  ['库内上级会查不到', { AB: 'Boss' }],
  ['同工号的人会看不到', { C: 'TAKEN' }],
  ['上级行已经失败', { AB: 'C3' }],
] as const)('AC-IMP-ONB 5b C4 S-10 失权后正好轮到%s的一行：记失权，不记成该行错误', async (_name, cells) => {
  const w = await workerWorld(database().db);
  await w.employee('Boss', w.orgId);
  const batchId = await w.precheckRows([row(2), row(3), row(4, cells), row(5)]);
  await w.employee('TAKEN', w.orgId);
  const order: number[] = [];
  w.hooks.after = async (rowNo, tx) => {
    order.push(rowNo);
    if (order.length === 2) await w.take.scope(tx);
  };
  if ('AB' in cells && cells.AB === 'C3') await w.employee('C3', w.orgId);
  await w.execute(batchId);
  const done = await w.results(batchId);
  expect(done.results[4]).toBe(STOPPED);
  expect(done).toMatchObject({ status: 'failed', lastError: 'SUBMITTER_FORBIDDEN' });
  expect(await w.find('C4')).toBeNull();
});

it('AC-IMP-ONB 5b C4 S-10 领批前提交人被移出租户：不重试，一行都不写，批次 failed', async () => {
  const w = await workerWorld(database().db);
  const batchId = await w.precheckRows(FIVE);
  await w.queue(batchId);
  await w.run(w.take.member);
  const before = await w.snapshot();
  await expect(w.drain(batchId), '就地停批，不抛出去等重试').resolves.toBeUndefined();
  await expectStopped(w, batchId, [], [2, 3, 4, 5, 6]);
  expect(await w.snapshot()).toEqual(before);
  // queue 用掉第 1 次，这次是第 2 次；之后再来也没有可领的
  const done = await w.results(batchId);
  expect(done.attempts).toBe(2);
  expect(await w.takeOver(batchId)).toEqual(done);
});

it('AC-IMP-ONB 5b C4 S-10 处理两行后提交人被移出租户：已成功的留着，当前行整行回滚，其余不再去试', async () => {
  const w = await workerWorld(database().db);
  const batchId = await w.precheckRows(FIVE);
  const tried: number[] = [];
  w.hooks.before = async (rowNo, tx) => {
    tried.push(rowNo);
    // 与第 4 行写入同一事务的记号：没有整行回滚就会留在结果行上，由 expectStopped 查出
    if (rowNo === 4)
      await tx.execute(sql`UPDATE import_row_results SET target_id=gen_random_uuid()
        WHERE batch_id=${batchId} AND row_no=4`);
  };
  w.hooks.after = (rowNo, tx) => (rowNo === 3 ? w.take.member(tx) : undefined);
  const done = await w.execute(batchId);
  await expectStopped(w, batchId, [2, 3], [4, 5, 6]);
  expect(done.attempts).toBe(1);
  expect(tried, '停下以后不再逐行去试').toEqual([2, 3, 4]);
});

const pidOf = async (tx: Tx) => rowsOf<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid;

/** 等到 waiter 这个进程被挡住，返回挡住它的进程。 */
async function blockersOf(db: Db, waiter: number) {
  for (let i = 0; i < 400; i += 1) {
    const [found] = rowsOf<{ pids: number[] }>(await db.execute(sql`SELECT pg_blocking_pids(${waiter}::int) AS pids`));
    if (found!.pids.length) return found!.pids;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('接管的连接没有被挡住');
}

it('AC-IMP-ONB 5b C4 停批时租约已被接管：旧执行者什么都不写，由接管者收尾', async () => {
  const { db } = database();
  const w = await workerWorld(db);
  const batchId = await w.precheckRows(FIVE);
  const bump = (tx: Tx) => tx.execute(sql`UPDATE exit_import_batches SET attempts=attempts+1 WHERE id=${batchId}`);
  /** 接管先报出自己的连接号，再去抢批次行。 */
  const takeover = (report: (pid: number) => void) =>
    w.run(async (tx) => {
      report(await pidOf(tx));
      await bump(tx);
    });
  let taken: Promise<unknown> = Promise.resolve();
  w.hooks.after = (rowNo, tx) => (rowNo === 3 ? w.take.object(tx) : undefined);
  // 第 4 行持有批次行锁时，接管排在它后面；这一行因失权回滚，接管先于旧执行者的收尾落库
  w.hooks.before = async (rowNo, tx) => {
    if (rowNo !== 4) return;
    const waiter = new Promise<number>((resolve) => {
      taken = takeover(resolve);
    });
    // 等待者就是接管的连接，挡住它的只有当前行事务。PGlite 只有一个连接，接管自然排在后面
    if (testDbMode() === 'pg') expect(await blockersOf(db, await waiter)).toEqual([await pidOf(tx)]);
  };
  const left = await w.execute(batchId);
  await taken;
  expect(left.results).toEqual({ 2: OK, 3: OK, 4: 'pending', 5: 'pending', 6: 'pending' });
  expect(left).toMatchObject({ status: 'running', lastError: null, attempts: 2 });
  w.hooks.before = undefined;
  await w.takeOver(batchId);
  await expectStopped(w, batchId, [2, 3], [4, 5, 6]);
});
