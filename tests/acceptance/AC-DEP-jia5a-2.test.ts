import { randomUUID } from 'node:crypto';
import { createTenant, sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import { createJobFailureMonitor } from '../../apps/api/src/job-failure-alert.js';

const testDb = useTestDb();
let a: string;
let b: string;
beforeEach(async () => {
  const seed = () => {
    const meta = { actorUserId: null, commandId: randomUUID() };
    return createTenant(testDb().db, { code: randomUUID(), name: '告警测试租户' }, meta);
  };
  a = (await seed()).id;
  b = (await seed()).id;
});

const job = 'employment.activation';

function capture(threshold?: string) {
  vi.stubEnv('JOB_FAILURE_ALERT_THRESHOLD', threshold);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const records = () =>
    log.mock.calls.map((args) => {
      expect(args).toEqual([expect.any(String)]);
      return JSON.parse(args[0]);
    });
  return { ...createJobFailureMonitor(testDb().db), records };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('AC-DEP-jia5a-2 定时任务连续失败告警', () => {
  it('每次失败记 error，第三次加一条 alert，持续失败不重报，成功后重新计数', async () => {
    const { failure, success, records } = capture();
    const error = new AppError('SERVICE_UNAVAILABLE', '合成业务值', { employeeId: '不得输出' });
    for (let i = 0; i < 4; i++) await failure(job, a, error);
    await success(job, a);
    for (let i = 0; i < 3; i++) await failure(job, a, error);
    const entry = (count: number, level = 'error') => ({
      event: 'job.failure',
      level,
      job,
      tenantId: a,
      code: 'SERVICE_UNAVAILABLE',
      count,
    });
    const streak = [entry(1), entry(2), entry(3), entry(3, 'alert')];
    expect(records()).toEqual([...streak, entry(4), ...streak]);
  });

  it('按任务和租户独立累计，成功只复位本组，错误码变化不打断连续失败', async () => {
    const { failure, success, records } = capture('2');
    await failure(job, a, new Error('员工明细'));
    await failure(job, b, { code: 'EMPLOYEE_123', details: '合成明细' });
    await failure('offer.sync', a, null);
    await success(job, a);
    await failure(job, a, null);
    await failure(job, b, new AppError('CONFLICT', '合成内容'));
    await failure('offer.sync', a, null);
    const logs = records();
    expect(logs.map((r) => r.count)).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
    expect(logs[1]).toEqual({
      event: 'job.failure',
      job,
      tenantId: b,
      level: 'error',
      code: 'INTERNAL_ERROR',
      count: 1,
    });
    expect(logs.filter((r) => r.level === 'alert')).toEqual([
      { event: 'job.failure', job, tenantId: b, level: 'alert', code: 'CONFLICT', count: 2 },
      { event: 'job.failure', job: 'offer.sync', tenantId: a, level: 'alert', code: 'INTERNAL_ERROR', count: 2 },
    ]);
  });

  it('阈值为 1 时首次即告警，平台扫描和租户任务互不复位', async () => {
    const { failure, success, records } = capture('1');
    await failure(job, null, new Error('合成业务值'));
    await success(job, a);
    const other = createJobFailureMonitor(testDb().db);
    await other.failure(job, null, { code: 'constructor' });
    await other.success(job, null);
    await failure(job, null, null);
    const row = { event: 'job.failure', job, tenantId: null, code: 'INTERNAL_ERROR' };
    expect(records()).toEqual([
      { ...row, level: 'error', count: 1 },
      { ...row, level: 'alert', count: 1 },
      { ...row, level: 'error', count: 2 },
      { ...row, level: 'error', count: 1 },
      { ...row, level: 'alert', count: 1 },
    ]);
  });

  it('P2-1 两个实例接力，成功跨实例复位，重建实例仍延续计数', async () => {
    const first = capture();
    const second = createJobFailureMonitor(testDb().db);
    await first.failure(job, a, null);
    await first.failure(job, a, null);
    await second.failure(job, a, null);
    await first.failure(job, a, null);
    await second.success(job, a);
    await first.failure(job, a, null);
    await second.failure(job, a, null);
    await createJobFailureMonitor(testDb().db).failure(job, a, null);
    const logs = first.records();
    expect(logs.filter((r) => r.level === 'error').map((r) => r.count)).toEqual([1, 2, 3, 4, 1, 2, 3]);
    expect(logs.filter((r) => r.level === 'alert').map((r) => r.count)).toEqual([3, 3]);
  });

  it('P2-1 并发失败原子递增，仅命中一次阈值，其他租户读不到计数', async () => {
    const { records } = capture();
    await Promise.all(Array.from({ length: 6 }, () => createJobFailureMonitor(testDb().db).failure(job, a, null)));
    const logs = records();
    expect(
      logs
        .filter((r) => r.level === 'error')
        .map((r) => r.count)
        .sort(),
    ).toEqual([1, 2, 3, 4, 5, 6]);
    expect(logs.filter((r) => r.level === 'alert').map((r) => r.count)).toEqual([3]);
    await withTenant(testDb().db, b, async (tx) => {
      const result = await tx
        .select({ job: sql`job` })
        .from(sql`job_failure_counts`)
        .where(sql`tenant_id=${a}`);
      expect(result).toEqual([]);
    });
  });

  it('P2-1 共享库故障不抛出，不伪造次数或泄露参数，复位失败可识别', async () => {
    const { failure, success, records } = capture('1');
    vi.spyOn(testDb().db, 'transaction').mockRejectedValue(new Error('SQL 参数和合成业务值'));
    await failure(job, a, new AppError('CONFLICT', '合成数据'));
    await success(job, a);
    const base = { level: 'error', job, tenantId: a, count: null };
    expect(records()).toEqual([
      { ...base, event: 'job.failure', code: 'CONFLICT' },
      { ...base, event: 'job.failure.reset_failed', code: 'SERVICE_UNAVAILABLE' },
    ]);
  });

  // 模拟连接池排队：事务入口被占住，放行后排队的写入才真正执行（PGlite 与真 PG 行为一致）。
  function stallEntry() {
    const db = testDb().db;
    const real = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const late: Promise<unknown>[] = [];
    const spy = vi.spyOn(db, 'transaction').mockImplementation(((...args: unknown[]) => {
      const run = gate.then(() => real(...args));
      late.push(run);
      return run;
    }) as never);
    return {
      settled: async () => (release(), await Promise.allSettled(late), spy.mockRestore()),
    };
  }
  const within = (ms: number, work: Promise<unknown>) =>
    Promise.race([work, new Promise((_, reject) => setTimeout(() => reject(new Error('上报未在期限内返回')), ms))]);

  it('P2-2 事务入口被占住时，两种上报在期限内返回并留下 count=null 日志', async () => {
    vi.stubEnv('JOB_FAILURE_REPORT_TIMEOUT_MS', '50');
    const { failure, success, records } = capture();
    const stall = stallEntry();
    try {
      await within(2000, Promise.all([failure(job, a, new AppError('CONFLICT', '合成')), success(job, b)]));
    } finally {
      await stall.settled();
    }
    const base = { level: 'error', count: null };
    expect(records()).toEqual([
      { ...base, event: 'job.failure', job, tenantId: a, code: 'CONFLICT' },
      { ...base, event: 'job.failure.reset_failed', job, tenantId: b, code: 'SERVICE_UNAVAILABLE' },
    ]);
  });

  async function withShortReportDeadline(report: () => Promise<unknown>) {
    vi.stubEnv('JOB_FAILURE_REPORT_TIMEOUT_MS', '50');
    try {
      await report();
    } finally {
      vi.stubEnv('JOB_FAILURE_REPORT_TIMEOUT_MS', '5000');
    }
  }

  it('P2-2 超时后迟到执行的递增与复位作废，不打乱后续计数', async () => {
    const { failure, success, records } = capture();
    await failure(job, a, null);
    const stall = stallEntry();
    try {
      await withShortReportDeadline(() => within(2000, Promise.all([failure(job, a, null), success(job, a)])));
    } finally {
      await stall.settled();
    }
    await failure(job, a, null);
    expect(
      records()
        .filter((r) => r.level === 'error' && r.count !== null)
        .map((r) => r.count),
    ).toEqual([1, 2]);
  });

  // 透传真实事务，只记录调用与迟到结果；可选让提交确认延迟返回（提交已完成，确认晚于期限到达）。
  function trackTx(confirmDelayMs = 0) {
    const db = testDb().db;
    const real = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    const calls: Promise<unknown>[] = [];
    vi.spyOn(db, 'transaction').mockImplementation(((...args: unknown[]) => {
      const run = real(...args).then(async (value) => {
        if (confirmDelayMs) await new Promise((resolve) => setTimeout(resolve, confirmDelayMs));
        return value;
      });
      calls.push(run);
      return run;
    }) as never);
    return {
      calls,
      settled: async () => (await Promise.allSettled(calls), await new Promise((resolve) => setImmediate(resolve))),
    };
  }

  it('P2-2a 提交确认迟到但已成功时，达到阈值只补告警一次，不再写库', async () => {
    const { failure, records } = capture();
    await failure(job, a, null);
    await failure(job, a, null);
    const tx = trackTx(300);
    await withShortReportDeadline(() => within(2000, failure(job, a, null)));
    await tx.settled();
    vi.mocked(testDb().db.transaction).mockRestore();
    await failure(job, a, null);
    expect(records().map((r) => [r.level, r.count])).toEqual([
      ['error', 1],
      ['error', 2],
      ['error', null],
      ['alert', 3],
      ['error', 4],
    ]);
    expect(tx.calls).toHaveLength(1);
  });

  it('P2-2a 迟到确认为失败（写入被放弃）时不告警，下一次失败仍正常到阈值', async () => {
    const { failure, records } = capture();
    await failure(job, a, null);
    await failure(job, a, null);
    const stall = stallEntry();
    try {
      await withShortReportDeadline(() => within(2000, failure(job, a, null)));
    } finally {
      await stall.settled();
    }
    await new Promise((resolve) => setImmediate(resolve));
    await failure(job, a, null);
    expect(records().map((r) => [r.level, r.count])).toEqual([
      ['error', 1],
      ['error', 2],
      ['error', null],
      ['error', 3],
      ['alert', 3],
    ]);
  });

  it('P3-1 迟到告警的日志输出抛错时被隔离，不产生未处理 rejection，也不再写库', async () => {
    const { failure } = capture();
    await failure(job, a, null);
    await failure(job, a, null);
    const rejected: unknown[] = [];
    const onRejected = (reason: unknown) => rejected.push(reason);
    process.on('unhandledRejection', onRejected);
    try {
      const tx = trackTx(300);
      const log = vi.mocked(console.error);
      log.mockImplementation((line) => {
        if (JSON.parse(String(line)).level === 'alert') throw new Error('日志输出故障');
      });
      await withShortReportDeadline(() => within(2000, failure(job, a, null)));
      await tx.settled();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(rejected).toEqual([]);
      expect(log.mock.calls.filter(([line]) => JSON.parse(String(line)).level === 'alert')).toHaveLength(1);
      expect(tx.calls).toHaveLength(1);
    } finally {
      process.off('unhandledRejection', onRejected);
    }
  });

  // 期限只接受 1～2147483647 的整数（Node 定时器上限），否则回退 5000。
  it.each([
    ['0', 5000],
    ['1', 1],
    ['2147483647', 2147483647],
    ['2147483648', 5000],
    ['abc', 5000],
  ])('P2-3 期限配置 %j 实际生效 %d 毫秒', async (raw, expected) => {
    vi.stubEnv('JOB_FAILURE_REPORT_TIMEOUT_MS', raw);
    const { failure } = capture();
    const tx = trackTx();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await failure(job, a, null);
    await tx.settled();
    expect(timers.mock.calls.map((call) => call[1])).toContain(expected);
  });

  it.each(['', '0', '-1', '2.5', '2x', '9007199254740992'])('无效阈值 %j 回退到 3', async (raw) => {
    const { failure, records } = capture(raw);
    for (let i = 0; i < 3; i++) await failure(job, a, null);
    expect(records().map((r) => r.level)).toEqual(['error', 'error', 'error', 'alert']);
  });
});
