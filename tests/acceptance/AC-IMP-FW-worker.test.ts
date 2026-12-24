/**
 * AC-IMP-FW F-01（通用侧）/ T-06 / 通用执行循环（F-645 §9.1、§7.4 末两段、§11；附录 B）。
 * 只在测试里注册假处理器：通用 worker 只领已注册的非离职批次，按 kind 分派；离职与未注册批次不被动。
 * 通用收尾只汇总计数、置终态，不写操作日志与通知（归各处理器片与 S3b）。读写租户数据一律走 withTenant。
 */
import './support/exit-gate-enforced.js';
import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { EXIT_IMPORT_MAX_ATTEMPTS } from '@italent/domain';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import { createEmployee } from '../../apps/api/src/modules/employment/employees.js';
import {
  drainExitImports,
  drainImports,
  exitImportIdle,
  installExitImportTestHooks,
  runImportBatch,
  startExitImportScheduler,
  wakeExitImports,
  wakeImports,
} from '../../apps/api/src/modules/employment/exit-import-worker.js';
import { ImportKindRegistry, type ImportKindHandler } from '../../apps/api/src/modules/employment/import-kind.js';
import { handlerSteps } from '../../apps/api/src/modules/employment/import-worker.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { importWorld, type ImportWorld } from './AC-DM-30-support.js';

const database = useTestDb();
afterEach(() => installExitImportTestHooks(database().db, {}));

type Kind = 'onboard' | 'tenant' | 'assignment' | 'exit';
type Unit = { sheet: string; key: string | null; rowNos: number[] };
type Context = { tx: Tx; tenantId: string; batchId: string; submittedBy: string };
interface Call {
  kind: string;
  tenantId: string;
  batchId: string;
  unit: Unit;
}

/** 排一个批次；rows 为 [sheet, row_no, unit_key]，行结果初始 pending。 */
async function enqueue(x: ImportWorld, kind: Kind, rows: readonly [string, number, string | null][] = []) {
  const id = randomUUID();
  await x.q(sql`INSERT INTO exit_import_batches (tenant_id,id,command_id,submitted_by,file_name,kind,total)
    VALUES (${x.tenantId},${id},${id},${x.session.user.id},'test.xlsx',${kind},${Math.max(rows.length, 1)})`);
  for (const [sheet, rowNo, key] of rows)
    await x.q(sql`INSERT INTO import_row_results (tenant_id,batch_id,sheet,row_no,unit_key)
      VALUES (${x.tenantId},${id},${sheet},${rowNo},${key})`);
  return id;
}

interface FakeOptions {
  write?: (unit: Unit) => void;
  authorize?: () => Promise<boolean>;
}

/** 假处理器：写入时在本单元行上打 source_code 标记（与行结果同事务，回滚即消失），并记下调用。 */
function fake(kind: 'onboard' | 'tenant', calls: Call[], options: FakeOptions = {}): ImportKindHandler {
  return {
    kind,
    columns: [],
    parseRow: (row) => row,
    precheckUnit: async () => {},
    async writeUnit(context, raw) {
      const { tx, tenantId, batchId } = context as Context;
      const unit = raw as Unit;
      calls.push({ kind, tenantId, batchId, unit: { sheet: unit.sheet, key: unit.key, rowNos: unit.rowNos } });
      const rowNos = `{${unit.rowNos.join(',')}}`;
      await tx.execute(sql`UPDATE import_row_results SET source_code=${`${kind}:${tenantId}`}
        WHERE tenant_id=${tenantId} AND batch_id=${batchId} AND sheet=${unit.sheet} AND row_no=ANY(${rowNos}::int[])`);
      options.write?.(unit);
    },
    authorize: options.authorize ?? (async () => true),
    reasonText: (reason) => reason,
    purge: async () => {},
  };
}

function registryOf(...handlers: ImportKindHandler[]) {
  const registry = new ImportKindRegistry();
  for (const handler of handlers) registry.register(handler);
  return registry;
}

const resultsOf = (x: ImportWorld, batchId: string) =>
  x.q<{ sheet: string; row_no: number; status: string; source_code: string | null; errors: unknown[] }>(
    sql`SELECT sheet, row_no, status, source_code, errors FROM import_row_results
      WHERE tenant_id=${x.tenantId} AND batch_id=${batchId} ORDER BY sheet, row_no`,
  );

const batchRow = async (x: ImportWorld, batchId: string) =>
  (
    await x.q<Record<string, unknown>>(sql`SELECT status, attempts, lease_until, last_error, created_count,
      error_row_count, error_count, skipped_count, overwritten_count, finished_at IS NOT NULL AS finished,
      round(extract(epoch FROM expires_at - finished_at) / 86400)::int AS retain_days,
      extract(epoch FROM lease_until - now())::float AS lease_seconds
      FROM exit_import_batches WHERE tenant_id=${x.tenantId} AND id=${batchId}`)
  )[0]!;

const expireLease = (x: ImportWorld) =>
  x.q(sql`UPDATE exit_import_batches SET lease_until=now() - interval '1 second'
    WHERE tenant_id=${x.tenantId} AND status='running'`);

it('AC-IMP-FW F-01 通用侧：只领已注册的非离职批次并按 kind 分派，离职与未注册批次的状态、尝试次数、租约不动', async () => {
  const x = await importWorld(database().db, 'fw-w1');
  const calls: Call[] = [];
  const registry = registryOf(fake('onboard', calls), fake('tenant', calls));
  const exit = await enqueue(x, 'exit');
  const unregistered = await enqueue(x, 'assignment', [['任职', 1, null]]);
  const stale = await enqueue(x, 'assignment', [['任职', 1, null]]);
  await x.q(sql`UPDATE exit_import_batches SET status='running', lease_until=now() - interval '1 minute'
    WHERE tenant_id=${x.tenantId} AND id=${stale}`);
  const onboard = await enqueue(x, 'onboard', [
    ['人员', 1, null],
    ['人员', 2, null],
  ]);
  const tenant = await enqueue(x, 'tenant', [
    ['组织', 1, 'b1'],
    ['组织', 2, 'b1'],
    ['人员', 1, null],
  ]);
  const untouched = sql`SELECT id, status, attempts, lease_until, revision FROM exit_import_batches
    WHERE tenant_id=${x.tenantId} AND id IN (${exit}, ${unregistered}, ${stale}) ORDER BY id`;
  const before = await x.q(untouched);

  expect(await drainImports(x.db, x.tenantId, registry)).toEqual({ batches: 2 });

  expect(await x.q(untouched)).toEqual(before);
  expect(calls).toEqual([
    { kind: 'onboard', tenantId: x.tenantId, batchId: onboard, unit: { sheet: '人员', key: null, rowNos: [1] } },
    { kind: 'onboard', tenantId: x.tenantId, batchId: onboard, unit: { sheet: '人员', key: null, rowNos: [2] } },
    { kind: 'tenant', tenantId: x.tenantId, batchId: tenant, unit: { sheet: '人员', key: null, rowNos: [1] } },
    { kind: 'tenant', tenantId: x.tenantId, batchId: tenant, unit: { sheet: '组织', key: 'b1', rowNos: [1, 2] } },
  ]);
  for (const [id, kind, rows] of [
    [onboard, 'onboard', 2],
    [tenant, 'tenant', 3],
  ] as const) {
    expect(await batchRow(x, id)).toMatchObject({
      status: 'completed',
      attempts: 1,
      lease_until: null,
      last_error: null,
      created_count: rows,
      error_row_count: 0,
      error_count: 0,
      finished: true,
      retain_days: 15,
    });
    expect((await resultsOf(x, id)).map((r) => [r.status, r.source_code])).toEqual(
      Array.from({ length: rows }, () => ['succeeded', `${kind}:${x.tenantId}`]),
    );
  }
  // 通用收尾不写操作日志、不发通知；离职 worker 侧仍只领离职
  expect(
    await x.q(sql`SELECT 1 FROM approval_notifications WHERE tenant_id=${x.tenantId}
      AND business_id IN (${onboard}, ${tenant})`),
  ).toEqual([]);
  expect(await drainExitImports(x.db, x.tenantId)).toEqual({ batches: 1 });
  expect(await batchRow(x, exit)).toMatchObject({ status: 'completed', attempts: 1 });
  expect(await batchRow(x, unregistered)).toMatchObject({ status: 'queued', attempts: 0 });
  expect(await drainImports(x.db, x.tenantId, new ImportKindRegistry())).toEqual({ batches: 0 });
});

it('AC-IMP-FW F-01 调度器每轮在离职执行后对同一注册表跑通用 drain', async () => {
  const x = await importWorld(database().db, 'fw-w2');
  const calls: Call[] = [];
  const exit = await enqueue(x, 'exit');
  const onboard = await enqueue(x, 'onboard', [['人员', 1, null]]);
  const errors: unknown[] = [];
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const scheduler = startExitImportScheduler(x.db, {
      clock: () => new Date(),
      onError: (error) => errors.push(error),
      intervalMs: 1000,
      registry: registryOf(fake('onboard', calls)),
    });
    vi.advanceTimersByTime(1000);
    await scheduler.stop();
  } finally {
    vi.useRealTimers();
  }
  expect(errors).toEqual([]);
  expect(await batchRow(x, exit)).toMatchObject({ status: 'completed' });
  expect(await batchRow(x, onboard)).toMatchObject({ status: 'completed', created_count: 1 });
  expect(calls).toHaveLength(1);
});

it('AC-IMP-FW T-06 两租户各有排队的通用批次：各自 withTenant，互不写对方的批次与行结果', async () => {
  const db = database().db;
  const a = await importWorld(db, 'fw-w3a');
  const b = await importWorld(db, 'fw-w3b');
  const calls: Call[] = [];
  const paths: string[] = [];
  const handler = fake('onboard', calls);
  const registry = registryOf({
    ...handler,
    async writeUnit(context, unit) {
      const { tx, tenantId } = context as Context;
      const [path] = rowsOf<{ t: string }>(await tx.execute(sql`SELECT current_setting('app.tenant_id', true) AS t`));
      paths.push(`${tenantId}=${path!.t}`);
      return handler.writeUnit(context, unit);
    },
  });
  const batchA = await enqueue(a, 'onboard', [['人员', 1, null]]);
  const batchB = await enqueue(b, 'onboard', [
    ['人员', 1, null],
    ['人员', 2, null],
  ]);

  await drainImports(db, a.tenantId, registry);
  await drainImports(db, b.tenantId, registry);

  expect(paths).toEqual([a, b, b].map((x) => `${x.tenantId}=${x.tenantId}`));
  expect(calls.map((c) => [c.tenantId, c.batchId])).toEqual([
    [a.tenantId, batchA],
    [b.tenantId, batchB],
    [b.tenantId, batchB],
  ]);
  for (const [x, id, rows, other] of [
    [a, batchA, 1, batchB],
    [b, batchB, 2, batchA],
  ] as const) {
    expect(await batchRow(x, id)).toMatchObject({ status: 'completed', created_count: rows });
    expect((await resultsOf(x, id)).map((r) => r.source_code)).toEqual(
      Array.from({ length: rows }, () => `onboard:${x.tenantId}`),
    );
    // 本租户路径下看不到对方的批次与行结果
    expect(await x.q(sql`SELECT 1 FROM import_row_results WHERE batch_id=${other}`)).toEqual([]);
    expect(await x.q(sql`SELECT 1 FROM exit_import_batches WHERE id=${other}`)).toEqual([]);
  }
});

it('AC-IMP-FW §9.1 同租户的通用单飞独立于离职循环：离职批次卡住时通用批次照常收尾', async () => {
  const x = await importWorld(database().db, 'fw-w4');
  const calls: Call[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  installExitImportTestHooks(x.db, { beforeBatch: () => gate });
  const exit = await enqueue(x, 'exit');
  const onboard = await enqueue(x, 'onboard', [['人员', 1, null]]);
  wakeExitImports(x.db, x.tenantId);
  await new Promise<void>((resolve) => setImmediate(resolve));
  wakeImports(x.db, x.tenantId, registryOf(fake('onboard', calls)));
  await vi.waitFor(async () => expect(await batchRow(x, onboard)).toMatchObject({ status: 'completed' }));
  expect(await batchRow(x, exit)).toMatchObject({ status: 'running' });
  release();
  await exitImportIdle(x.db);
  expect(await batchRow(x, exit)).toMatchObject({ status: 'completed' });
});

describe('AC-IMP-FW 通用执行循环（§9.1，DEC-1179）', () => {
  it('单元成功：同 unit_key 的多行一并写入并置 succeeded，计数汇总', async () => {
    const x = await importWorld(database().db, 'fw-w5');
    const calls: Call[] = [];
    const id = await enqueue(x, 'tenant', [
      ['组织', 1, 'k1'],
      ['组织', 2, 'k2'],
      ['组织', 3, 'k1'],
    ]);
    await drainImports(x.db, x.tenantId, registryOf(fake('tenant', calls)));
    expect(calls.map((c) => c.unit)).toEqual([
      { sheet: '组织', key: 'k1', rowNos: [1, 3] },
      { sheet: '组织', key: 'k2', rowNos: [2] },
    ]);
    expect((await resultsOf(x, id)).map((r) => r.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
    expect(await batchRow(x, id)).toMatchObject({ status: 'completed', created_count: 3, error_row_count: 0 });
  });

  it('4xx 业务拒绝：本单元写入回滚、行置 failed 并记原因，其余单元照常', async () => {
    const x = await importWorld(database().db, 'fw-w6');
    const calls: Call[] = [];
    const handler = fake('onboard', calls, {
      write: (unit) => {
        if (unit.rowNos.includes(2)) throw new AppError('VALIDATION_FAILED', '合成业务拒绝');
      },
    });
    const id = await enqueue(x, 'onboard', [
      ['人员', 1, null],
      ['人员', 2, null],
      ['人员', 3, null],
    ]);
    await drainImports(x.db, x.tenantId, registryOf(handler));
    const rows = await resultsOf(x, id);
    expect(rows.map((r) => [r.status, r.source_code])).toEqual([
      ['succeeded', `onboard:${x.tenantId}`],
      ['failed', null],
      ['succeeded', `onboard:${x.tenantId}`],
    ]);
    expect(rows[1]!.errors).toEqual([{ column: null, reason: 'VALIDATION_FAILED' }]);
    expect(await batchRow(x, id)).toMatchObject({
      status: 'completed',
      created_count: 2,
      error_row_count: 1,
      error_count: 1,
    });
  });

  it('5xx 系统故障：本轮中止，批次留 running、写 last_error、租约缩到约 1 分钟，故障单元仍 pending', async () => {
    const x = await importWorld(database().db, 'fw-w7');
    const handler = fake('onboard', [], {
      write: (unit) => {
        if (unit.rowNos.includes(2)) throw new AppError('SERVICE_UNAVAILABLE', '合成系统故障');
      },
    });
    const id = await enqueue(x, 'onboard', [
      ['人员', 1, null],
      ['人员', 2, null],
    ]);
    await expect(drainImports(x.db, x.tenantId, registryOf(handler))).rejects.toThrow('合成系统故障');
    const batch = await batchRow(x, id);
    expect(batch).toMatchObject({ status: 'running', attempts: 1, last_error: 'SERVICE_UNAVAILABLE', finished: false });
    expect(batch.lease_seconds).toBeGreaterThan(30);
    expect(batch.lease_seconds).toBeLessThanOrEqual(60);
    expect((await resultsOf(x, id)).map((r) => [r.status, r.source_code])).toEqual([
      ['succeeded', `onboard:${x.tenantId}`],
      ['pending', null],
    ]);
  });

  it('尝试次数超上限：仍有 pending 则终态 failed、剩余行 SYSTEM_ERROR；无 pending 则正常收尾', async () => {
    const x = await importWorld(database().db, 'fw-w8');
    const calls: Call[] = [];
    const registry = registryOf(fake('onboard', calls));
    const left = await enqueue(x, 'onboard', [['人员', 1, null]]);
    const done = await enqueue(x, 'onboard', [['人员', 1, null]]);
    await x.q(sql`UPDATE import_row_results SET status='succeeded' WHERE tenant_id=${x.tenantId} AND batch_id=${done}`);
    await x.q(sql`UPDATE exit_import_batches SET status='running', attempts=${EXIT_IMPORT_MAX_ATTEMPTS},
      lease_until=now() - interval '1 second' WHERE tenant_id=${x.tenantId} AND id IN (${left}, ${done})`);
    expect(await drainImports(x.db, x.tenantId, registry)).toEqual({ batches: 2 });
    expect(calls).toEqual([]);
    expect(await batchRow(x, left)).toMatchObject({
      status: 'failed',
      attempts: EXIT_IMPORT_MAX_ATTEMPTS + 1,
      last_error: 'ATTEMPTS_EXCEEDED',
      error_row_count: 1,
      lease_until: null,
    });
    expect((await resultsOf(x, left))[0]).toMatchObject({
      status: 'failed',
      errors: [{ column: null, reason: 'SYSTEM_ERROR' }],
    });
    expect(await batchRow(x, done)).toMatchObject({ status: 'completed', created_count: 1, last_error: null });
  });

  it('复核走 handler.authorize：返回 false 时剩余 pending 行记 SUBMITTER_FORBIDDEN 并收尾，不写入', async () => {
    const x = await importWorld(database().db, 'fw-w9');
    const calls: Call[] = [];
    const id = await enqueue(x, 'onboard', [
      ['人员', 1, null],
      ['人员', 2, null],
    ]);
    await drainImports(x.db, x.tenantId, registryOf(fake('onboard', calls, { authorize: async () => false })));
    expect(calls).toEqual([]);
    expect((await resultsOf(x, id)).map((r) => [r.status, r.errors])).toEqual([
      ['failed', [{ column: null, reason: 'SUBMITTER_FORBIDDEN' }]],
      ['failed', [{ column: null, reason: 'SUBMITTER_FORBIDDEN' }]],
    ]);
    expect(await batchRow(x, id)).toMatchObject({ status: 'completed', error_row_count: 2, error_count: 2 });
  });
});

it('AC-IMP-FW §9.1 租约接管（同 F-493-10①）后旧执行者不改他人的行与批次：已处理行不重写，旧领取的收尾落空', async () => {
  const x = await importWorld(database().db, 'fw-w10');
  const calls: Call[] = [];
  let broken = true;
  const handler = fake('onboard', calls, {
    write: (unit) => {
      if (broken && unit.rowNos.includes(3)) throw new Error('合成系统故障');
    },
  });
  const registry = registryOf(handler);
  const id = await enqueue(
    x,
    'onboard',
    [1, 2, 3].map((n) => ['人员', n, null] as [string, number, null]),
  );
  await expect(drainImports(x.db, x.tenantId, registry)).rejects.toThrow('合成系统故障');
  const before = await resultsOf(x, id);
  expect(before.map((r) => r.status)).toEqual(['succeeded', 'succeeded', 'pending']);
  const stale = { id, kind: 'onboard', submittedBy: x.session.user.id, attempts: 1 };

  // 新执行者已领取（attempts=2、租约有效）时，旧执行者复核失败也不能替它收尾、改它的 pending 行
  await x.q(sql`UPDATE exit_import_batches SET attempts=2, lease_until=now() + interval '5 minutes'
    WHERE tenant_id=${x.tenantId} AND id=${id}`);
  const forbidden = { ...handler, authorize: async () => false };
  await runImportBatch(x.db, x.tenantId, stale, handlerSteps(x.db, x.tenantId, stale, forbidden));
  expect(await batchRow(x, id)).toMatchObject({ status: 'running', attempts: 2, finished: false });
  expect(await resultsOf(x, id)).toEqual(before);

  broken = false;
  calls.length = 0;
  await expireLease(x);
  expect(await drainImports(x.db, x.tenantId, registry)).toEqual({ batches: 1 });
  expect(calls.map((c) => c.unit.rowNos)).toEqual([[3]]);
  const after = await resultsOf(x, id);
  expect(after.slice(0, 2)).toEqual(before.slice(0, 2));
  const closed = await batchRow(x, id);
  expect(closed).toMatchObject({ status: 'completed', attempts: 3, created_count: 3, last_error: null });

  // 旧执行者醒来：没有 pending 可写，收尾按旧领取落空，批次与行都不变
  calls.length = 0;
  await runImportBatch(x.db, x.tenantId, stale, handlerSteps(x.db, x.tenantId, stale, handler));
  expect(calls).toEqual([]);
  expect(await batchRow(x, id)).toEqual(closed);
  expect(await resultsOf(x, id)).toEqual(after);
});

it('AC-IMP-FW §9.1 租约接管后旧执行者走成功 / 4xx / 5xx：不调处理器，接管者的行、租约与 last_error 都不变', async () => {
  const x = await importWorld(database().db, 'fw-w11');
  for (const mode of ['ok', '4xx', '5xx'] as const) {
    const calls: Call[] = [];
    const handler = fake('onboard', calls, {
      write: () => {
        if (mode === '4xx') throw new AppError('VALIDATION_FAILED', '合成业务拒绝');
        if (mode === '5xx') throw new AppError('SERVICE_UNAVAILABLE', '合成系统故障');
      },
    });
    const id = await enqueue(x, 'onboard', [
      ['人员', 1, null],
      ['人员', 2, null],
    ]);
    // 第 1 次领取的租约过期后被第 2 次领取接管：接管者持有 attempts=2、剩余约 240 秒的租约，行仍 pending
    await x.q(sql`UPDATE exit_import_batches SET status='running', attempts=2, started_at=now(),
      lease_until=now() + interval '240 seconds' WHERE tenant_id=${x.tenantId} AND id=${id}`);
    const pick = ({ status, attempts, lease_until, last_error, finished }: Record<string, unknown>) => ({
      status,
      attempts,
      lease_until,
      last_error,
      finished,
    });
    const rows = await resultsOf(x, id);
    const batch = pick(await batchRow(x, id));
    const stale = { id, kind: 'onboard', submittedBy: x.session.user.id, attempts: 1 };
    const errors: unknown[] = [];
    await runImportBatch(x.db, x.tenantId, stale, handlerSteps(x.db, x.tenantId, stale, handler)).catch(
      (error: unknown) => errors.push(error),
    );
    expect({ mode, calls, errors }).toEqual({ mode, calls: [], errors: [] });
    expect(await resultsOf(x, id)).toEqual(rows);
    expect(pick(await batchRow(x, id))).toEqual(batch);
  }
});

it('AC-IMP-FW §11 调度补偿与通用唤醒共用同租户单飞：第二批在第一批释放后才执行', async () => {
  const x = await importWorld(database().db, 'fw-w12');
  const first = await enqueue(x, 'onboard', [
    ['人员', 1, null],
    ['人员', 2, null],
  ]);
  const second = await enqueue(x, 'onboard', [['人员', 1, null]]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const paused = new Promise<void>((resolve) => (entered = resolve));
  // 屏障放在事务之外（PGlite 单连接，事务里停会挡住所有人）：首批复核事务提交后，它的下一个事务开始前停住
  let pauseNext = false;
  const db = new Proxy(x.db, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (key !== 'transaction' || typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        if (pauseNext) {
          pauseNext = false;
          entered();
          await gate;
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const firstSeenBySecond: string[] = [];
  const handler = fake('onboard', []);
  const registry = registryOf({
    ...handler,
    async authorize(context) {
      const { tx, batchId } = context as Context;
      if (batchId === first) pauseNext = true;
      if (batchId === second) {
        const [row] = rowsOf<{ status: string }>(
          await tx.execute(sql`SELECT status FROM exit_import_batches WHERE id=${first}`),
        );
        firstSeenBySecond.push(row!.status);
      }
      return true;
    },
  });
  wakeImports(db, x.tenantId, registry);
  await paused;
  const errors: unknown[] = [];
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const scheduler = startExitImportScheduler(db, {
      clock: () => new Date(),
      onError: (error) => errors.push(error),
      intervalMs: 1000,
      registry,
    });
    vi.advanceTimersByTime(1000);
    // 调度器这一轮起跑、首批仍停在屏障上：给它足够时间去领第二批
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    release();
    await scheduler.stop();
  } finally {
    vi.useRealTimers();
  }
  await exitImportIdle(db);
  expect(errors).toEqual([]);
  expect(firstSeenBySecond).toEqual(['completed']);
  expect(await batchRow(x, first)).toMatchObject({ status: 'completed', created_count: 2 });
  expect(await batchRow(x, second)).toMatchObject({ status: 'completed', created_count: 1 });
});

it('AC-IMP-FW §9.1 收尾汇总混合终态：处理器预置的 succeeded_with_warning / skipped / overwritten 保留并分别计数', async () => {
  const x = await importWorld(database().db, 'fw-w13');
  const preset: Record<number, string> = { 2: 'succeeded_with_warning', 3: 'skipped', 4: 'overwritten' };
  const handler = fake('onboard', []);
  const registry = registryOf({
    ...handler,
    async writeUnit(context, unit) {
      await handler.writeUnit(context, unit);
      const { tx, tenantId, batchId } = context as Context;
      const rowNo = (unit as Unit).rowNos[0]!;
      const status = preset[rowNo];
      if (!status) return;
      const warnings = status === 'succeeded_with_warning' ? [{ column: 'C', reason: 'FIELD_HIDDEN' }] : [];
      await tx.execute(sql`UPDATE import_row_results SET status=${status}, errors=${JSON.stringify(warnings)}::jsonb
        WHERE tenant_id=${tenantId} AND batch_id=${batchId} AND row_no=${rowNo}`);
    },
  });
  const id = await enqueue(
    x,
    'onboard',
    [1, 2, 3, 4, 5].map((n) => ['人员', n, null] as [string, number, null]),
  );
  await drainImports(x.db, x.tenantId, registry);
  expect((await resultsOf(x, id)).map((r) => r.status)).toEqual([
    'succeeded',
    'succeeded_with_warning',
    'skipped',
    'overwritten',
    'succeeded',
  ]);
  expect(await batchRow(x, id)).toMatchObject({
    status: 'completed',
    created_count: 3,
    error_row_count: 1,
    error_count: 1,
    skipped_count: 1,
    overwritten_count: 1,
  });
});

it('AC-IMP-FW S-27 通用写入保留已登记 4xx，拒绝未登记码入库', async () => {
  const x = await importWorld(database().db, 'fw-s27');
  const codes = ['FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'ATTACHMENT_INVALID'] as const;
  const id = await enqueue(
    x,
    'onboard',
    codes.map((_, i) => ['人员', i + 1, null]),
  );
  const handler = fake('onboard', [], {
    write({ rowNos }) {
      throw new AppError(codes[rowNos[0]! - 1]!, '合成业务拒绝');
    },
  });
  await drainImports(x.db, x.tenantId, registryOf(handler));
  expect((await resultsOf(x, id)).map((row) => row.errors)).toEqual(
    ['FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'RESULT_SCOPE_CHANGED'].map((reason) => [{ column: null, reason }]),
  );
});

it('AC-IMP-FW A-06 收尾的带警告覆盖不重复计入新增', async () => {
  const x = await importWorld(database().db, 'fw-a06');
  const id = await enqueue(x, 'onboard', [
    ['人员', 1, null],
    ['人员', 2, null],
  ]);
  const handler = fake('onboard', []);
  await drainImports(
    x.db,
    x.tenantId,
    registryOf({
      ...handler,
      async writeUnit({ tx, tenantId, batchId }, unit) {
        const n = (unit as Unit).rowNos[0]!;
        await tx.execute(sql`UPDATE import_row_results SET status='succeeded_with_warning',
        errors='[{"column":"C","reason":"IGNORED_ON_OVERWRITE"}]'::jsonb,
        decision=${n === 1 ? 'overwrite' : null}, conflict_kind=${n === 1 ? 'PERSON_EXISTS' : null}
        WHERE tenant_id=${tenantId} AND batch_id=${batchId} AND row_no=${n}`);
      },
    }),
  );
  expect(await batchRow(x, id)).toMatchObject({ created_count: 1, overwritten_count: 1 });
});

it.each(['errors', 'conflict_kind'])('AC-IMP-FW S-27 处理器直写未登记 %s 使整个单元和建档回滚', async (field) => {
  const x = await importWorld(database().db, 'fw-invalid-' + field);
  const before = await x.employeeCount();
  const id = await enqueue(x, 'onboard', [
    ['人员', 1, 'pair'],
    ['人员', 2, 'pair'],
  ]);
  let wrote = false;
  const handler: ImportKindHandler = {
    ...fake('onboard', []),
    async writeUnit({ tx, tenantId, submittedBy, batchId }) {
      await createEmployee(
        tx,
        {
          tenantId,
          userId: submittedBy,
          timezone: x.session.tenant.timezone,
          now: new Date(),
          commandId: randomUUID(),
          expectedRevision: 0,
        },
        { code: null, name: '合成回滚员工' },
      );
      const errors = [{ column: 'C', reason: 'FIELD_HIDDEN' }];
      if (field === 'errors') errors.push({ column: 'D', reason: 'UNREGISTERED_S27' });
      const result = await tx.execute(sql`UPDATE import_row_results SET status='succeeded_with_warning',
        errors=${JSON.stringify(errors)}::jsonb,conflict_kind=${field === 'conflict_kind' ? 'UNREGISTERED_S27' : null}
        WHERE tenant_id=${tenantId} AND batch_id=${batchId} AND sheet='人员' AND row_no=2 RETURNING row_no`);
      wrote = rowsOf(result).length === 1;
    },
  };
  await expect(drainImports(x.db, x.tenantId, registryOf(handler))).rejects.toThrow('未登记导入原因码');
  expect(wrote).toBe(true);
  expect(await x.employeeCount()).toBe(before);
  expect(await batchRow(x, id)).toMatchObject({ status: 'running', last_error: 'Error' });
  const rows = await x.q(sql`SELECT status,errors,conflict_kind FROM import_row_results
    WHERE tenant_id=${x.tenantId} AND batch_id=${id} ORDER BY row_no`);
  expect(rows).toEqual([1, 2].map(() => ({ status: 'pending', errors: [], conflict_kind: null })));
});

it('AC-IMP-FW R-03 already_done 携带覆盖决定也不增加本批收尾覆盖数', async () => {
  const x = await importWorld(database().db, 'fw-r03');
  const id = await enqueue(x, 'tenant', [
    ['任职', 1, 'group'],
    ['任职', 2, 'group'],
  ]);
  const handler: ImportKindHandler = {
    ...fake('tenant', []),
    async writeUnit({ tx, tenantId, batchId }) {
      await tx.execute(sql`UPDATE import_row_results SET conflict_kind='ASSIGNMENT_EXISTS',decision='overwrite',
        status=CASE WHEN row_no=1 THEN 'already_done' ELSE 'succeeded' END
        WHERE tenant_id=${tenantId} AND batch_id=${batchId}`);
    },
  };
  await drainImports(x.db, x.tenantId, registryOf(handler));
  expect(await batchRow(x, id)).toMatchObject({ status: 'completed', created_count: 0, overwritten_count: 1 });
});

it.each(['errors', 'conflict_kind'])(
  'AC-IMP-FW S-27 同组已失败行直写未登记 %s 时撤销建档并恢复整个单元',
  async (field) => {
    const x = await importWorld(database().db, 'fw-peer-' + field);
    const before = await x.employeeCount();
    const id = await enqueue(x, 'onboard', [
      ['人员', 1, 'pair'],
      ['人员', 2, 'pair'],
    ]);
    const original = [{ column: 'C', reason: 'INVALID_DATE' }];
    await x.q(sql`UPDATE import_row_results SET status='failed',errors=${JSON.stringify(original)}::jsonb
      WHERE tenant_id=${x.tenantId} AND batch_id=${id} AND sheet='人员' AND row_no=2`);
    let wrote = false;
    const handler: ImportKindHandler = {
      ...fake('onboard', []),
      async writeUnit({ tx, tenantId, submittedBy, batchId }, raw) {
        expect((raw as Unit).rowNos).toEqual([1]);
        await createEmployee(
          tx,
          {
            tenantId,
            userId: submittedBy,
            timezone: x.session.tenant.timezone,
            now: new Date(),
            commandId: randomUUID(),
            expectedRevision: 0,
          },
          { code: null, name: '合成同组员工' },
        );
        const unknown = 'UNREGISTERED_PEER';
        const errors = field === 'errors' ? [...original, { column: 'D', reason: unknown }] : original;
        const result = await tx.execute(sql`UPDATE import_row_results
          SET errors=${JSON.stringify(errors)}::jsonb,conflict_kind=${field === 'conflict_kind' ? unknown : null}
          WHERE tenant_id=${tenantId} AND batch_id=${batchId} AND sheet='人员' AND row_no=2 AND status='failed'
          RETURNING row_no`);
        wrote = rowsOf(result).length === 1;
      },
    };
    await expect(drainImports(x.db, x.tenantId, registryOf(handler))).rejects.toThrow('未登记导入原因码');
    expect(wrote).toBe(true);
    expect(await x.employeeCount()).toBe(before);
    expect(await batchRow(x, id)).toMatchObject({ status: 'running', last_error: 'Error' });
    expect(
      await x.q(sql`SELECT status,errors,conflict_kind FROM import_row_results
        WHERE tenant_id=${x.tenantId} AND batch_id=${id} ORDER BY row_no`),
    ).toEqual([
      { status: 'pending', errors: [], conflict_kind: null },
      { status: 'failed', errors: original, conflict_kind: null },
    ]);
  },
);

it('AC-IMP-FW S-27 已失败行不参与成功置位，其他表、组和空键单行互不影响', async () => {
  const x = await importWorld(database().db, 'fw-unit-boundary');
  const id = await enqueue(x, 'onboard', [
    ['甲', 1, 'pair'],
    ['甲', 2, 'pair'],
    ['甲', 3, null],
    ['甲', 4, null],
    ['甲', 5, 'other'],
    ['乙', 1, 'pair'],
  ]);
  // 单元外的历史未知码不能阻止当前单元提交。
  await x.q(sql`UPDATE import_row_results SET status='failed',
    errors=CASE WHEN sheet='甲' AND row_no=2 THEN '[{"column":"C","reason":"INVALID_DATE"}]'::jsonb
      ELSE '[{"column":"C","reason":"UNKNOWN_HISTORY"}]'::jsonb END
    WHERE tenant_id=${x.tenantId} AND batch_id=${id} AND (sheet='乙' OR row_no IN (2,4,5))`);
  const calls: Call[] = [];
  await drainImports(x.db, x.tenantId, registryOf(fake('onboard', calls)));
  expect(calls.map((c) => c.unit.rowNos)).toEqual([[1], [3]]);
  const rows = await resultsOf(x, id);
  expect(rows.filter((r) => r.status === 'succeeded').map((r) => [r.sheet, r.row_no])).toEqual([
    ['甲', 1],
    ['甲', 3],
  ]);
  expect(rows.filter((r) => r.status === 'failed')).toHaveLength(4);
});
