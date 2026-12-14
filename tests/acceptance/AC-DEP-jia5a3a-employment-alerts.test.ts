import { randomUUID } from 'node:crypto';
import { createTenant, type Db, platformCommandLedger, runPlatformCommand } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DutyScheduler from '../../apps/api/src/modules/duty-transfer/scheduler.js';
import { AppError } from '../../apps/api/src/errors.js';
import { createJobFailureMonitor } from '../../apps/api/src/job-failure-alert.js';
import {
  startEmploymentActivationScheduler,
  runEmploymentActivations,
  type EmploymentActivationRun,
} from '../../apps/api/src/modules/employment/activation-scheduler.js';

// 让指定租户的“指定日期转交”这一步抛出带登记错误码的异常，真实的 runEmploymentActivations 会把它记进该租户的 run 结果
const dutyFault = vi.hoisted(() => ({ tenantId: null as string | null }));
vi.mock('../../apps/api/src/modules/duty-transfer/scheduler.js', async (importOriginal) => {
  const original = await importOriginal<typeof DutyScheduler>();
  return {
    ...original,
    runDueMenuDutyTransfers: (...args: Parameters<typeof original.runDueMenuDutyTransfers>) => {
      if (args[1].id === dutyFault.tenantId) throw new AppError('SERVICE_UNAVAILABLE', '合成转交故障');
      return original.runDueMenuDutyTransfers(...args);
    },
  };
});

const testDb = useTestDb();
const clock = () => new Date('2026-12-01T00:00:00Z');
const SECRET = 'EMP-合成员工号-9527';
const tenants: string[] = [];
beforeEach(async () => {
  tenants.length = 0;
  for (let i = 0; i < 3; i++) {
    const meta = { actorUserId: null, commandId: randomUUID() };
    tenants.push((await createTenant(testDb().db, { code: randomUUID(), name: '告警租户' }, meta)).id);
  }
});
afterEach(() => (vi.restoreAllMocks(), vi.unstubAllEnvs(), (dutyFault.tenantId = null)));

const run = (tenantId: string, over: Partial<EmploymentActivationRun> = {}): EmploymentActivationRun => ({
  tenantId,
  businessDate: '2026-12-01',
  ranAt: clock().toISOString(),
  activated: [],
  failed: [],
  suspended: [],
  skippedLocked: 0,
  errors: [],
  nextCursor: null,
  ...over,
});
const records = (log: { mock: { calls: unknown[][] } }) =>
  log.mock.calls.map(([line]) => JSON.parse(line as string)).filter((r) => String(r.event).startsWith('job.failure'));

describe('AC-DEP-jia5a3a 定时生效接入失败告警', () => {
  const scenario = async (fake: (cursor?: string) => EmploymentActivationRun[]) => {
    const [, , c] = tenants as [string, string, string];
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const monitor = createJobFailureMonitor(testDb().db);
    await monitor.failure('employment.activation', c, new Error('早先失败')); // 跑完应被清零
    log.mockClear();
    const onError = vi.fn();
    const runFake = vi.fn(async (_db, _meta, input: { cursor?: string } = {}) => ({ runs: fake(input.cursor) }));
    const scheduler = startEmploymentActivationScheduler(testDb().db, {
      intervalMs: 60_000,
      clock,
      onError,
      monitor,
      run: runFake,
    });
    await scheduler.stop();
    const failures = records(log).filter((r) => r.job === 'employment.activation');
    return { failures: failures.map((r) => [r.tenantId, r.code, r.count]), log, onError, monitor };
  };
  const unavailable = () => Object.assign(new Error(SECRET), { code: 'SERVICE_UNAVAILABLE' });

  it('run.errors 逐租户上报且只带错误码，没出错的租户清零', async () => {
    const [a, b, c] = tenants as [string, string, string];
    const errors = [{ employeeId: SECRET, code: 'SERVICE_UNAVAILABLE' }];
    const { failures, log, onError, monitor } = await scenario(() => [run(a, { errors }), run(b), run(c)]);
    expect(failures).toEqual([[a, 'SERVICE_UNAVAILABLE', 1]]);
    expect(JSON.stringify(log.mock.calls) + onError.mock.calls.map(String)).not.toContain(SECRET);
    await monitor.failure('employment.activation', c, new Error('再失败'));
    expect(records(log).at(-1)).toMatchObject({ tenantId: c, count: 1 });
  });

  it('续页中途失败归到该租户上报，且不当作成功清零', async () => {
    const [a, b, c] = tenants as [string, string, string];
    const pages = (cursor?: string) => {
      if (cursor) throw unavailable();
      return [run(a), run(b, { nextCursor: randomUUID() }), run(c)];
    };
    const { failures, log, monitor } = await scenario(pages);
    expect(failures).toEqual([[b, 'SERVICE_UNAVAILABLE', 1]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
    await monitor.failure('employment.activation', c, new Error('再失败'));
    expect(records(log).at(-1)).toMatchObject({ tenantId: c, count: 2 });
  });

  it('续页抛错时，首次返回里其他租户已有的失败也各计一次，且本轮不清零', async () => {
    const [a, b, c] = tenants as [string, string, string];
    const duty = {
      completed: 0,
      failed: 0,
      skippedLocked: 0,
      errors: [{ employeeId: null, code: 'SERVICE_UNAVAILABLE' }],
    };
    const pages = (cursor?: string) => {
      if (cursor) throw unavailable();
      const errors = [{ employeeId: SECRET, code: 'SERVICE_UNAVAILABLE' }];
      return [run(a, { nextCursor: randomUUID() }), run(b, { errors }), run(c, { dutyTransfer: duty })];
    };
    const { failures, log, monitor } = await scenario(pages);
    expect(failures).toHaveLength(3);
    // c 在场景里先有 1 次失败，这一轮没被清零，所以是 2
    expect(failures).toEqual(
      expect.arrayContaining([
        [a, 'SERVICE_UNAVAILABLE', 1],
        [b, 'SERVICE_UNAVAILABLE', 1],
        [c, 'SERVICE_UNAVAILABLE', 2],
      ]),
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
    await monitor.failure('employment.activation', c, new Error('再失败'));
    expect(records(log).at(-1)).toMatchObject({ tenantId: c, count: 3 });
  });

  describe('同一时间槽的台账重放不重复累计', () => {
    const start = (at: Date, runner: typeof runEmploymentActivations) =>
      startEmploymentActivationScheduler(testDb().db, {
        intervalMs: 60_000,
        clock: () => at,
        onError: () => {},
        monitor: createJobFailureMonitor(testDb().db),
        run: runner,
      });
    const failed = (b: string) => [run(b, { errors: [{ employeeId: SECRET, code: 'SERVICE_UNAVAILABLE' }] })];
    const seedLedger = (slot: number, runs: EmploymentActivationRun[]) =>
      runPlatformCommand(
        testDb().db,
        { actorUserId: null, commandId: `emp-act:${slot}` },
        'employment.activation.run',
        { tenantId: null, cursor: null, limit: 200 },
        async () => ({ runs }),
      );

    it('一次首跑加两次重放：租户 b 只计 1 次，重放也不清零 b', async () => {
      const b = tenants[1]!;
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const at = new Date('2026-12-02T00:00:00Z'); // 台账全库共用，换一天的槽，免得别的用例也读到重放
      const slot = Math.floor(at.getTime() / 60_000) * 60_000;
      await seedLedger(slot, failed(b)); // 台账里已是首跑结果，后两个实例读到的是重放
      const first = vi.fn(async () => ({ runs: failed(b) })); // 首跑实例：本次执行产生的结果
      await start(at, first as never).stop();
      for (let i = 0; i < 2; i++) await start(at, runEmploymentActivations).stop();
      const mine = records(log).filter((r) => r.job === 'employment.activation');
      expect(mine.map((r) => [r.tenantId, r.count])).toEqual([[b, 1]]);
      await createJobFailureMonitor(testDb().db).failure('employment.activation', b, new Error('再失败'));
      expect(records(log).at(-1)).toMatchObject({ tenantId: b, count: 2 });
    });

    it('三个不同的失败槽才产生 alert', async () => {
      const b = tenants[1]!;
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const minute of [0, 1, 2]) {
        const at = new Date(clock().getTime() + minute * 60_000);
        await start(at, (async () => ({ runs: failed(b) })) as never).stop();
      }
      const mine = records(log).filter((r) => r.job === 'employment.activation');
      expect(mine.filter((r) => r.level === 'alert').map((r) => [r.tenantId, r.count])).toEqual([[b, 3]]);
      expect(mine.filter((r) => r.level === 'error').map((r) => r.count)).toEqual([1, 2, 3]);
    });
  });

  describe('同一时间槽按（任务、槽、租户）原子登记，不靠对象身份', () => {
    const at = (day: string) => new Date(`2026-12-${day}T00:00:00Z`); // 台账全库共用，每个用例换一天的槽
    const start = (db: Db, when: Date) =>
      startEmploymentActivationScheduler(db, {
        intervalMs: 60_000,
        clock: () => when,
        onError: () => {},
        monitor: createJobFailureMonitor(testDb().db),
      });
    const mineOf = (log: { mock: { calls: unknown[][] } }, b: string) =>
      records(log)
        .filter((r) => r.job === 'employment.activation' && r.tenantId === b)
        .map((r) => [r.level, r.count]);
    // 只让台账登记那次事务“提交成功但确认丢失”：命令执行器回查时读到的是本实例刚提交的结果
    // hold：台账提交成功后先通知 committed，再等 release 才抛确认丢失（用屏障控制提交与回查之间的顺序）
    const lostConfirmation = (real: Db, hold?: { committed: () => void; release: Promise<void> }) =>
      new Proxy(real, {
        get(target, prop) {
          if (prop !== 'transaction') return Reflect.get(target, prop, target);
          return async (fn: (tx: unknown) => Promise<unknown>, config?: unknown) => {
            let ledger = false;
            const result = await target.transaction((tx) => {
              const spy = new Proxy(tx, {
                get(inner, key) {
                  if (key !== 'insert') return Reflect.get(inner, key, inner);
                  return (table: unknown) => (
                    (ledger ||= table === platformCommandLedger),
                    inner.insert(table as never)
                  );
                },
              });
              return fn(spy);
            }, config as never);
            if (ledger) {
              hold?.committed();
              await hold?.release;
              throw Object.assign(new Error('连接断开，提交确认丢失'), { code: '08006' });
            }
            return result;
          };
        },
      });
    // 租户 b 的所有租户事务抛错：续页在登记续页台账之前就失败
    const tenantDown = (real: Db, b: string) =>
      new Proxy(real, {
        get(target, prop) {
          if (prop !== 'transaction') return Reflect.get(target, prop, target);
          return (fn: (tx: unknown) => Promise<unknown>, config?: unknown) =>
            target.transaction((tx) => {
              const guard = new Proxy(tx, {
                get(inner, key) {
                  if (key !== 'execute') return Reflect.get(inner, key, inner);
                  return (query: unknown, ...rest: unknown[]) => {
                    const text = JSON.stringify(query);
                    if (text.includes('app.tenant_id') && text.includes(b))
                      throw new AppError('SERVICE_UNAVAILABLE', '合成故障');
                    return (inner.execute as (...args: unknown[]) => unknown)(query, ...rest);
                  };
                },
              });
              return fn(guard);
            }, config as never);
        },
      });

    it('首跑提交成功但确认丢失、回查命中自己刚提交的结果：租户 b 仍计 1 次，后续重放不再累计', async () => {
      const b = tenants[1]!;
      dutyFault.tenantId = b;
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      await start(lostConfirmation(testDb().db), at('03')).stop();
      expect(mineOf(log, b)).toEqual([['error', 1]]);
      for (let i = 0; i < 2; i++) await start(testDb().db, at('03')).stop();
      expect(mineOf(log, b)).toEqual([['error', 1]]);
    });

    it('首页成功重放、续页持续抛错：三个实例串行，租户 b 只计 1 次且无 alert', async () => {
      const [a, b, c] = tenants as [string, string, string];
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const when = at('04');
      const slot = Math.floor(when.getTime() / 60_000) * 60_000;
      await runPlatformCommand(
        testDb().db,
        { actorUserId: null, commandId: `emp-act:${slot}` },
        'employment.activation.run',
        { tenantId: null, cursor: null, limit: 200 },
        async () => ({ runs: [run(a), run(b, { nextCursor: randomUUID() }), run(c)] }),
      );
      for (let i = 0; i < 3; i++) await start(tenantDown(testDb().db, b), when).stop();
      expect(mineOf(log, b)).toEqual([['error', 1]]);
      expect(records(log).filter((r) => r.level === 'alert')).toEqual([]);
    });

    it('首页成功重放、续页持续抛错：三个实例并发，租户 b 只计 1 次且无 alert', async () => {
      const [a, b, c] = tenants as [string, string, string];
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const when = at('05');
      const slot = Math.floor(when.getTime() / 60_000) * 60_000;
      await runPlatformCommand(
        testDb().db,
        { actorUserId: null, commandId: `emp-act:${slot}` },
        'employment.activation.run',
        { tenantId: null, cursor: null, limit: 200 },
        async () => ({ runs: [run(a), run(b, { nextCursor: randomUUID() }), run(c)] }),
      );
      const instances = [0, 1, 2].map(() => start(tenantDown(testDb().db, b), when));
      await Promise.all(instances.map((scheduler) => scheduler.stop()));
      expect(mineOf(log, b)).toEqual([['error', 1]]);
      expect(records(log).filter((r) => r.level === 'alert')).toEqual([]);
    });

    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      return { open, opened };
    };
    const minute = (day: string, n: number) => new Date(at(day).getTime() + n * 60_000);
    const jobLines = (log: { mock: { calls: unknown[][] } }, tenantId: string | null) =>
      records(log)
        .filter((r) => r.job === 'employment.activation' && r.tenantId === tenantId)
        .map((r) => [r.level, r.count]);

    it('租户路径：较新槽成功清零后，迟到的旧槽回查不再计入，槽 9、10 失败只计到 2 且无 alert', async () => {
      const b = tenants[1]!;
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      dutyFault.tenantId = b;
      await start(testDb().db, minute('06', 6)).stop(); // 槽 6：b 失败，计 1
      const committed = gate();
      const release = gate();
      // 槽 7：b 失败，台账提交成功但确认延迟
      const slow = start(
        lostConfirmation(testDb().db, { committed: committed.open, release: release.opened }),
        minute('06', 7),
      );
      const slowStopped = slow.stop();
      await committed.opened;
      dutyFault.tenantId = null;
      await start(testDb().db, minute('06', 8)).stop(); // 槽 8：另一实例成功，清零 b
      release.open(); // 槽 7 的实例收到连接错误，回查命中已提交的结果
      await slowStopped;
      expect(jobLines(log, b)).toEqual([['error', 1]]);
      dutyFault.tenantId = b;
      await start(testDb().db, minute('06', 9)).stop();
      await start(testDb().db, minute('06', 10)).stop();
      expect(jobLines(log, b)).toEqual([
        ['error', 1],
        ['error', 1],
        ['error', 2],
      ]);
      expect(records(log).filter((r) => r.level === 'alert')).toEqual([]);
    });

    it('平台扫描路径：较新槽成功复位后，迟到的旧槽失败不再计入，槽 9、10 失败只计到 2 且无 alert', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const down = (async () => {
        throw new AppError('SERVICE_UNAVAILABLE', '合成平台故障');
      }) as typeof runEmploymentActivations;
      const ok = (async () => ({ runs: [] })) as unknown as typeof runEmploymentActivations;
      const late = gate();
      const startRun = (n: number, runner: typeof runEmploymentActivations) =>
        startEmploymentActivationScheduler(testDb().db, {
          intervalMs: 60_000,
          clock: () => minute('07', n),
          onError: () => {},
          monitor: createJobFailureMonitor(testDb().db),
          run: runner,
        });
      await startRun(6, down).stop(); // 槽 6：平台级失败，计 1
      const slow = startRun(7, (async () => (await late.opened, down(null as never, null as never, {}, {}))) as never);
      const slowStopped = slow.stop();
      await startRun(8, ok).stop(); // 槽 8：另一实例成功，复位平台级计数
      late.open(); // 槽 7 的实例这时才报出失败
      await slowStopped;
      expect(jobLines(log, null)).toEqual([['error', 1]]);
      await startRun(9, down).stop();
      await startRun(10, down).stop();
      expect(jobLines(log, null)).toEqual([
        ['error', 1],
        ['error', 1],
        ['error', 2],
      ]);
      expect(records(log).filter((r) => r.level === 'alert')).toEqual([]);
    });

    // 同一槽里两个实例的成功与失败交错到达（P2-2d）：本槽首次真实失败必须登记 1 次，同槽成功不得清零已登记的失败
    describe.each([
      { path: '租户续页', days: ['08', '09', '10', '11', '12'] },
      { path: '平台扫描', days: ['16', '17', '18', '19', '20'] },
    ])('$path 同槽成功与失败交错', ({ path, days }) => {
      const platform = path === '平台扫描';
      const who = () => (platform ? null : tenants[1]!);
      // 失败实例在 hold 放行后才抛错：租户路径抛在 b 的续页，平台路径抛在整次扫描
      const runner = (hold: Promise<void> | null) =>
        (async (_db: Db, _meta: unknown, input: { cursor?: string } = {}) => {
          const [a, b, c] = tenants as [string, string, string];
          if (hold && (platform || input.cursor)) {
            await hold;
            throw new AppError('SERVICE_UNAVAILABLE', '合成故障');
          }
          if (platform) return { runs: [] };
          return { runs: input.cursor ? [run(b)] : [run(a), run(b, { nextCursor: randomUUID() }), run(c)] };
        }) as unknown as typeof runEmploymentActivations;
      const instance = (day: string, n: number, hold: Promise<void> | null) =>
        startEmploymentActivationScheduler(testDb().db, {
          intervalMs: 60_000,
          clock: () => minute(day, n),
          onError: () => {},
          monitor: createJobFailureMonitor(testDb().db),
          run: runner(hold),
        });
      // 槽 8、9 各失败一次：真实调度器，租户路径让 b 的转交步骤抛错，平台路径让整次扫描抛错
      const failLater = async (day: string) => {
        dutyFault.tenantId = tenants[1]!;
        const down = (async () => {
          throw new AppError('SERVICE_UNAVAILABLE', '合成平台故障');
        }) as typeof runEmploymentActivations;
        for (const n of [8, 9])
          await startEmploymentActivationScheduler(testDb().db, {
            intervalMs: 60_000,
            clock: () => minute(day, n),
            onError: () => {},
            monitor: createJobFailureMonitor(testDb().db),
            ...(platform ? { run: down } : {}),
          }).stop();
      };
      const fresh = async (day: string) => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        await instance(day, 1, null).stop(); // 槽 1 成功：把共用的平台计数行复位为 0
        return log;
      };

      it('成功先到、失败后到：本槽计 1 且有 1 条日志，槽 8、9 失败后计到 3 并告警 1 次', async () => {
        const [day] = days as [string];
        const log = await fresh(day);
        const hold = gate();
        const failing = instance(day, 7, hold.opened);
        const failingStopped = failing.stop();
        await instance(day, 7, null).stop(); // 同槽另一实例先完成并登记成功
        hold.open();
        await failingStopped;
        expect(jobLines(log, who())).toEqual([['error', 1]]);
        await failLater(day);
        expect(jobLines(log, who())).toEqual([
          ['error', 1],
          ['error', 2],
          ['error', 3],
          ['alert', 3],
        ]);
      });

      it('失败先到、成功后到：本槽计 1，同槽成功不清零，槽 8、9 失败后计到 3 并告警 1 次', async () => {
        const [, day] = days as [string, string];
        const log = await fresh(day);
        const hold = gate();
        hold.open();
        await instance(day, 7, hold.opened).stop();
        await instance(day, 7, null).stop();
        expect(jobLines(log, who())).toEqual([['error', 1]]);
        await failLater(day);
        expect(jobLines(log, who())).toEqual([
          ['error', 1],
          ['error', 2],
          ['error', 3],
          ['alert', 3],
        ]);
      });

      it('同槽重复失败：两个实例都失败，只计 1 次', async () => {
        const [, , day] = days as [string, string, string];
        const log = await fresh(day);
        const hold = gate();
        const both = [instance(day, 7, hold.opened).stop(), instance(day, 7, hold.opened).stop()];
        hold.open();
        await Promise.all(both);
        expect(jobLines(log, who())).toEqual([['error', 1]]);
        expect(records(log).filter((r) => r.level === 'alert')).toEqual([]);
      });

      // 槽 5、6 连续失败，已有计数 2（阈值 3）；槽 7 的成功与失败交错到达，结果都须是计数 3、alert 1 次（DEC-1310）
      const twice = async (day: string) => {
        const log = await fresh(day);
        for (const n of [5, 6]) {
          const open = gate();
          open.open();
          await instance(day, n, open.opened).stop();
        }
        expect(jobLines(log, who())).toEqual([
          ['error', 1],
          ['error', 2],
        ]);
        return log;
      };
      const three = [
        ['error', 1],
        ['error', 2],
        ['error', 3],
        ['alert', 3],
      ];

      it('已有计数 2：槽 7 成功先到、失败后到，计数接着加到 3，alert 恰 1 条', async () => {
        const day = days[3]!;
        const log = await twice(day);
        const hold = gate();
        const failingStopped = instance(day, 7, hold.opened).stop();
        await instance(day, 7, null).stop(); // 同槽另一实例先登记成功
        hold.open();
        await failingStopped;
        expect(jobLines(log, who())).toEqual(three);
      });

      it('已有计数 2：槽 7 失败先到、成功后到，计数 3，alert 恰 1 条', async () => {
        const day = days[4]!;
        const log = await twice(day);
        const hold = gate();
        hold.open();
        await instance(day, 7, hold.opened).stop();
        await instance(day, 7, null).stop();
        expect(jobLines(log, who())).toEqual(three);
      });
    });
  });

  it('租户路径故障：定时生效、离职账号、离职导入各为故障租户写 alert，正常租户无记录', async () => {
    const [a, b] = tenants as [string, string];
    vi.stubEnv('JOB_FAILURE_ALERT_THRESHOLD', '1');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const real = testDb().db;
    const broken = new Proxy(real, {
      get(target, prop) {
        if (prop !== 'transaction') return Reflect.get(target, prop, target);
        return (fn: (tx: unknown) => Promise<unknown>, config?: unknown) =>
          target.transaction((tx) => {
            const guard = new Proxy(tx, {
              get(inner, key) {
                if (key !== 'execute') return Reflect.get(inner, key, inner);
                return (query: unknown, ...rest: unknown[]) => {
                  if (JSON.stringify(query).includes('app.tenant_id') && JSON.stringify(query).includes(b))
                    throw Object.assign(new Error(SECRET), { code: 'SERVICE_UNAVAILABLE' });
                  return (inner.execute as (...args: unknown[]) => unknown)(query, ...rest);
                };
              },
            });
            return fn(guard);
          }, config as never);
      },
    });
    const scheduler = startEmploymentActivationScheduler(broken, {
      intervalMs: 1000,
      clock,
      onError: () => {},
      monitor: createJobFailureMonitor(real),
    });
    await new Promise((resolve) => setTimeout(resolve, 1600));
    await scheduler.stop();
    const alerts = records(log).filter((r) => r.level === 'alert');
    const jobs = ['employment.activation', 'employment.exit-account', 'employment.exit-import'];
    for (const name of jobs) expect(alerts).toContainEqual(expect.objectContaining({ job: name, tenantId: b }));
    expect(records(log).some((r) => r.tenantId === a)).toBe(false);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
  });
});
