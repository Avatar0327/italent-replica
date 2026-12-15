import { randomUUID } from 'node:crypto';
import { createTenant, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Db from '@italent/db';
import type * as Active from '../../apps/api/src/modules/employment/active-tenants.js';
import type * as Reg from '../../apps/api/src/modules/employment/auto-regularization-rules.js';
import type * as Assess from '../../apps/api/src/modules/employment/auto-assessment-rules.js';
import type * as Retire from '../../apps/api/src/modules/employment/retirement-compute.js';
import type * as Lease from '../../apps/api/src/modules/org-adjustment/runner-lease.js';
import { ERROR_STATUS } from '../../apps/api/src/errors.js';
import { createJobFailureMonitor } from '../../apps/api/src/job-failure-alert.js';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { runRetirementSlot } from '../../apps/api/src/modules/employment/retirement-scheduler.js';
import type { GroupExecutor } from '../../apps/api/src/modules/org-adjustment/execution-groups.js';
import { runOrgAdjustmentSlot } from '../../apps/api/src/modules/org-adjustment/execution-runner.js';
import { scheduleOrgAdjustmentExecution } from '../../apps/api/src/modules/org-adjustment/schedule.js';
import { orgPeopleWorld, TODAY } from './AC-ORG-people-support.js';
import { seedAdjustment, seedItem } from './support/org-adjustment-execution.js';

// 在各 run 函数“按租户读总开关 / 查未结执行”这一步抛带登记错误码的异常；错误消息里放业务值，断言它不进日志
// retireFail：这些租户的退休批次开关恒开、取候选抛错（批次中止，行仍 running）；seen：组织调整按序查过未结执行的租户
// beforeLedger：运行结果登记前的等待点（事务之外），让“另一实例”在本实例扫描结束、登记之前先登记
const fault = vi.hoisted(() => ({
  secret: 'EMP-合成员工号-9527',
  tenantId: null as string | null,
  purpose: null as string | null,
  retireFail: new Set<string>(),
  enumFail: null as string | null,
  seen: [] as string[],
  gate: null as Promise<void> | null,
  entered: null as (() => void) | null,
  hit(tenantId: unknown, purpose?: unknown) {
    if (tenantId !== this.tenantId || (this.purpose && purpose !== this.purpose)) return;
    throw Object.assign(new Error(this.secret), { code: 'SERVICE_UNAVAILABLE' });
  },
  async beforeLedger(commandId: string) {
    if (!this.gate || !commandId.startsWith('ret-rule:')) return;
    this.entered?.();
    await this.gate;
  },
}));
vi.mock('@italent/db', async (load) => {
  const m = await load<typeof Db>();
  return {
    ...m,
    runPlatformCommand: async (...a: Parameters<typeof m.runPlatformCommand>) => (
      await fault.beforeLedger(a[1].commandId),
      m.runPlatformCommand(...a)
    ),
  };
});
vi.mock('../../apps/api/src/modules/employment/active-tenants.js', async (load) => {
  const m = await load<typeof Active>();
  return {
    ...m,
    activeTenants: async function* (...a: Parameters<typeof m.activeTenants>) {
      for await (const tenant of m.activeTenants(...a)) {
        yield tenant;
        if (tenant.id === fault.enumFail) throw Object.assign(new Error(fault.secret), { code: 'SERVICE_UNAVAILABLE' });
      }
    },
  };
});
vi.mock('../../apps/api/src/modules/employment/auto-regularization-rules.js', async (load) => {
  const m = await load<typeof Reg>();
  return {
    ...m,
    readAutoRegularizationEnabled: (...a: Parameters<typeof m.readAutoRegularizationEnabled>) => (
      fault.hit(a[1]),
      m.readAutoRegularizationEnabled(...a)
    ),
  };
});
vi.mock('../../apps/api/src/modules/employment/auto-assessment-rules.js', async (load) => {
  const m = await load<typeof Assess>();
  return {
    ...m,
    readAutoAssessmentEnabled: (...a: Parameters<typeof m.readAutoAssessmentEnabled>) => (
      fault.hit(a[1]),
      m.readAutoAssessmentEnabled(...a)
    ),
  };
});
vi.mock('../../apps/api/src/modules/employment/retirement-compute.js', async (load) => {
  const m = await load<typeof Retire>();
  return {
    ...m,
    readRetirementSwitch: async (...a: Parameters<typeof m.readRetirementSwitch>) => (
      fault.hit(a[1], a[2]),
      fault.retireFail.has(a[1]) || m.readRetirementSwitch(...a)
    ),
    retirementCandidates: async (...a: Parameters<typeof m.retirementCandidates>) =>
      fault.retireFail.has(a[1])
        ? Promise.reject(Object.assign(new Error(fault.secret), { code: 'SERVICE_UNAVAILABLE' }))
        : m.retirementCandidates(...a),
  };
});
vi.mock('../../apps/api/src/modules/org-adjustment/runner-lease.js', async (load) => {
  const m = await load<typeof Lease>();
  return {
    ...m,
    hasOpenExecution: (...a: Parameters<typeof m.hasOpenExecution>) => (
      fault.seen.push(a[1]),
      fault.hit(a[1]),
      m.hasOpenExecution(...a)
    ),
  };
});

const testDb = useTestDb();
const clock = () => new Date('2026-12-01T12:00:00Z');
type Monitor = ReturnType<typeof createJobFailureMonitor>;
const db = () => testDb().db;
let slotNo = 1000; // 槽号全文件唯一：同槽命令 ID 会按台账重放，复用会跳过故障
const nextSlot = () => ++slotNo;
const CASES = [
  {
    name: '退休（第二批次中途）',
    job: 'employment.retirement',
    purpose: 'flexible_range',
    call: (s: number, e: (x: unknown) => void, monitor: Monitor) => runRetirementSlot(db(), s, clock, e, { monitor }),
  },
  {
    name: '组织调整',
    job: 'org-adjustment.execution',
    purpose: null,
    call: (s: number, e: (x: unknown) => void, monitor: Monitor) =>
      runOrgAdjustmentSlot(db(), clock, e, {}, { monitor, slot: s }),
  },
];

const tenants: string[] = [];
beforeEach(async () => {
  tenants.length = 0;
  for (let i = 0; i < 3; i++) {
    const meta = { actorUserId: null, commandId: randomUUID() };
    tenants.push((await createTenant(db(), { code: randomUUID(), name: '告警租户' }, meta)).id);
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(fault, { tenantId: null, purpose: null, enumFail: null, gate: null, entered: null, seen: [] });
  fault.retireFail.clear();
});

const records = (log: { mock: { calls: unknown[][] } }, job: string) =>
  log.mock.calls
    .map(([line]) => JSON.parse(line as string))
    .filter((r) => r.job === job && String(r.event).startsWith('job.failure'));
// 最后一个（按 id 升序）新建租户：它之前的租户都已先被处理，覆盖“中途失败”
const lastTenant = () => [...tenants].sort().at(-1)!;

describe.each(CASES)('AC-DEP-jia5a3b2 $name 接入失败告警', (c) => {
  const start = () => {
    fault.purpose = c.purpose;
    return { log: vi.spyOn(console, 'error').mockImplementation(() => {}), monitor: createJobFailureMonitor(db()) };
  };

  it('租户路径失败写一条结构化日志：字段齐全、无业务值，onError 照常回调', async () => {
    const { log, monitor } = start();
    const onError = vi.fn();
    fault.tenantId = lastTenant();
    await c.call(nextSlot(), onError, monitor);
    expect(records(log, c.job).map((r) => [r.level, r.tenantId, r.code, r.count])).toEqual([
      ['error', fault.tenantId, 'SERVICE_UNAVAILABLE', 1],
    ]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain(fault.secret); // onError 收原异常，由 logErrorCode 只记码
  });

  it('同任务同租户连续三个槽失败恰好一条 alert，第四槽不再重复', async () => {
    const { log, monitor } = start();
    fault.tenantId = lastTenant();
    for (let i = 0; i < 4; i++) await c.call(nextSlot(), () => {}, monitor);
    expect(records(log, c.job).map((r) => [r.level, r.count])).toEqual([
      ['error', 1],
      ['error', 2],
      ['error', 3],
      ['alert', 3],
      ['error', 4],
    ]);
  });

  it('无故障的槽把失败计数清零；之后再失败从 1 重新计', async () => {
    const { log, monitor } = start();
    const target = (fault.tenantId = lastTenant());
    await c.call(nextSlot(), () => {}, monitor);
    await c.call(nextSlot(), () => {}, monitor);
    fault.tenantId = null;
    await c.call(nextSlot(), () => {}, monitor);
    fault.tenantId = target;
    await c.call(nextSlot(), () => {}, monitor);
    expect(records(log, c.job).map((r) => r.count)).toEqual([1, 2, 1]);
  });

  it('租户之间计数互不影响', async () => {
    const { log, monitor } = start();
    const [a, b] = [tenants[0]!, tenants[1]!];
    for (const tenantId of [a, a, b]) {
      fault.tenantId = tenantId;
      await c.call(nextSlot(), () => {}, monitor);
    }
    const counts = (id: string) =>
      records(log, c.job)
        .filter((r) => r.tenantId === id)
        .map((r) => r.count);
    expect([counts(a), counts(b)]).toEqual([[1, 2], [1]]);
    expect(records(log, c.job).some((r) => r.level === 'alert')).toBe(false);
  });
});

describe('AC-DEP-jia5a3b2 退休汇总型失败按租户逐个上报', () => {
  const retire = (tenantId: string, purposes: object[]) => ({ runs: [{ tenantId, purposes }] });
  const aborted = { aborted: true, purpose: 'expected_date' };
  const failed = {
    aborted: false,
    purpose: 'flexible_range',
    failed: [{ employeeId: fault.secret, reason: fault.secret }],
  };

  // 替身两种模式：先即时回调再返回汇总（seen 失效时 onError 翻倍）/ 只返回汇总（汇总补报失效时一次都没有）
  const cases = [
    ['租约中止', [aborted], 'RETIREMENT_BATCH_ABORTED'],
    ['有员工处理失败', [failed], 'RETIREMENT_BATCH_FAILED'],
    ['两批次都失败只计一次', [aborted, failed], 'RETIREMENT_BATCH_ABORTED'],
  ] as const;
  const modes = [
    ['先即时回调再返回汇总', true],
    ['只返回汇总', false],
  ] as const;
  it.each(cases.flatMap(([n, p, c]) => modes.map(([m, immediate]) => [`${n}（${m}）`, p, c, immediate] as const)))(
    '%s：只有出错的租户计一次，带登记错误码，日志与 onError 不含业务值',
    async (_n, purposes, code, immediate) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const [a, b, c] = tenants as [string, string, string];
      const job = 'employment.retirement';
      const monitor = createJobFailureMonitor(db());
      await monitor.failure(job, c, new Error('早先失败'));
      log.mockClear();
      const onError = vi.fn();
      const run = async (_d: unknown, _m: unknown, _i: unknown, o?: { onTenantRun?: (r: object) => void }) => {
        const tenantRun = retire(b, [...purposes]).runs[0] as object;
        if (immediate) o?.onTenantRun?.(tenantRun);
        return { runs: [tenantRun, { tenantId: a, purposes: [] }] };
      };
      await runRetirementSlot(db(), nextSlot(), clock, onError, { monitor, run } as never);
      expect(records(log, job).map((r) => [r.tenantId, r.code, r.count])).toEqual([[b, code, 1]]);
      expect(onError).toHaveBeenCalledTimes(purposes.length); // 每个失败批次恰一次
      expect(JSON.stringify(log.mock.calls) + onError.mock.calls.map(String)).not.toContain(fault.secret);
      await monitor.failure(job, c, new Error('再失败')); // 没出错的租户 c 已被清零
      expect(records(log, job).at(-1)).toMatchObject({ tenantId: c, count: 1 });
    },
  );

  it('两个退休错误码已登记（告警日志不再落成 INTERNAL_ERROR）', () => {
    expect(Object.keys(ERROR_STATUS)).toEqual(
      expect.arrayContaining(['RETIREMENT_BATCH_ABORTED', 'RETIREMENT_BATCH_FAILED']),
    );
  });
});

describe('AC-DEP-jia5a3b2 退休：已确定的租户失败不因后序租户异常或同槽另一实例而丢失', () => {
  const JOB = 'employment.retirement';
  const start = () => ({
    log: vi.spyOn(console, 'error').mockImplementation(() => {}),
    monitor: createJobFailureMonitor(db()),
  });
  const summary = (log: Parameters<typeof records>[0]) => records(log, JOB).map((r) => [r.tenantId, r.level, r.count]);
  const call = (slot: number, monitor: Monitor) => runRetirementSlot(db(), slot, clock, () => {}, { monitor });

  it('提前退出（后序租户抛错）：排在后面、未处理的租户预置的失败计数不被清零', async () => {
    const { log, monitor } = start();
    const [, b, z] = [...tenants].sort() as [string, string, string];
    for (let i = 0; i < 2; i++) await monitor.failure(JOB, z, new Error('早先失败'));
    log.mockClear();
    fault.tenantId = b;
    await call(nextSlot(), monitor);
    await monitor.failure(JOB, z, new Error('再失败'));
    expect(summary(log)).toEqual([
      [b, 'error', 1],
      [z, 'error', 3],
      [z, 'alert', 3],
    ]);
  });

  it('P2-1 租户 a 批次中止后租户 b 抛错：a 的失败仍上报（2→3 恰好一次 alert），b 计一次，z 不清零', async () => {
    const { log, monitor } = start();
    const [a, b, z] = [...tenants].sort() as [string, string, string];
    for (const t of [a, a, z, z]) await monitor.failure(JOB, t, new Error('早先失败'));
    log.mockClear();
    fault.retireFail.add(a);
    fault.tenantId = b;
    await call(nextSlot(), monitor);
    await monitor.failure(JOB, z, new Error('再失败')); // z 没被处理，计数仍是 2 → 3
    expect(summary(log)).toEqual([
      [a, 'error', 3],
      [a, 'alert', 3],
      [b, 'error', 1],
      [z, 'error', 3],
      [z, 'alert', 3],
    ]);
    expect(records(log, JOB)[0]).toMatchObject({ code: 'RETIREMENT_BATCH_ABORTED' });
    expect(JSON.stringify(log.mock.calls)).not.toContain(fault.secret);
  });

  it('P2-1 平台枚举在 a 批次中止之后抛错：a 的失败仍上报，平台级失败另计', async () => {
    const { log, monitor } = start();
    const a = [...tenants].sort()[0]!;
    for (let i = 0; i < 2; i++) await monitor.failure(JOB, a, new Error('早先失败'));
    log.mockClear();
    fault.retireFail.add(a);
    fault.enumFail = a; // a 处理完、取下一个租户时枚举抛错
    await call(nextSlot(), monitor);
    expect(summary(log)).toEqual([
      [a, 'error', 3],
      [a, 'alert', 3],
      [null, 'error', 1],
    ]);
  });

  it('P2-2 同槽另一实例因租约仍有效先登记无错误结果：本实例的批次中止不丢（2→3 恰好一次 alert），重放不重复', async () => {
    const { log, monitor } = start();
    const a = [...tenants].sort()[0]!;
    for (let i = 0; i < 2; i++) await monitor.failure(JOB, a, new Error('早先失败'));
    log.mockClear();
    fault.retireFail.add(a);
    let release!: () => void;
    fault.gate = new Promise<void>((resolve) => (release = resolve));
    const entered = new Promise<void>((resolve) => (fault.entered = resolve));
    const slot = nextSlot();
    const x = call(slot, monitor); // 实例甲：批次中止，登记前被拦住
    await entered;
    fault.gate = null;
    await call(slot, monitor); // 实例乙：租约仍有效认领不到，先登记无错误结果
    release();
    await x;
    expect(summary(log)).toEqual([
      [a, 'error', 3],
      [a, 'alert', 3],
    ]);
    await call(slot, monitor); // 同槽重放
    expect(summary(log)).toHaveLength(2);
  });
});

describe('AC-DEP-jia5a3b2 组织调整一个租户抛错不影响其余租户', () => {
  it('排序最靠前的租户抛错上报，后面的租户确实做了业务预检并成功清零', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const monitor = createJobFailureMonitor(db());
    const [a, b, z] = [...tenants].sort() as [string, string, string];
    for (const t of [b, z]) await monitor.failure('org-adjustment.execution', t, new Error('早先失败'));
    fault.tenantId = a;
    await runOrgAdjustmentSlot(db(), clock, () => {}, {}, { monitor, slot: nextSlot() });
    fault.tenantId = null;
    expect(fault.seen.filter((t) => tenants.includes(t))).toEqual([a, b, z]); // a 之后的 b、z 都走了预检
    for (const t of [b, z]) await monitor.failure('org-adjustment.execution', t, new Error('再失败'), nextSlot());
    const counts = (id: string) =>
      records(log, 'org-adjustment.execution')
        .filter((r) => r.tenantId === id)
        .map((r) => r.count);
    expect([counts(a), counts(b), counts(z)]).toEqual([[1], [1, 1], [1, 1]]);
  });
});

describe('AC-DEP-jia5a3b2 组织调整可恢复失败（R2-T08 §7.7）按租户计次告警', () => {
  const JOB = 'org-adjustment.execution';
  // 同一个文件里先前建的世界也有未结执行：执行器只对被测租户出错（序列化失败非业务错误，进计次重试），其余照常完成
  const only =
    (tenantId: string, behave: GroupExecutor): GroupExecutor =>
    (tx, input) =>
      input.tenantId === tenantId ? behave(tx, input) : Promise.resolve('done');
  const recoverable: GroupExecutor = async () => {
    throw Object.assign(new Error(fault.secret), { code: '40001' });
  };
  const busy: GroupExecutor = async () => 'busy';

  /** 一个有未结执行的真实租户（一张已排期、已到期的单，一个组）；时钟只在本世界内走。 */
  async function world(label: string) {
    const w = await orgPeopleWorld(db(), label);
    let now = new Date(`${TODAY}T02:00:00.000Z`);
    const o = await w.org('组织一');
    const adjustment = await seedAdjustment(db(), w.tenant.id, {
      createdBy: w.user.id,
      subjectOrgId: o.id,
      effectiveDate: TODAY,
    });
    await seedItem(db(), w.tenant.id, adjustment.id, { seq: 1, target_org_id: o.id });
    const ctx = { tenantId: w.tenant.id, userId: w.user.id, timezone: w.tenant.timezone, now, commandId: randomUUID() };
    await withTenant(db(), w.tenant.id, (tx) => scheduleOrgAdjustmentExecution(tx, ctx, adjustment.id));
    const tenantId = w.tenant.id;
    return {
      tenantId,
      slot(monitor: Monitor, executor: GroupExecutor) {
        now = new Date(now.getTime() + 1000);
        const options = { holderToken: 'p', executors: { 2: only(tenantId, executor) } };
        return runOrgAdjustmentSlot(
          db(),
          () => now,
          () => {},
          options,
          { monitor, slot: nextSlot() },
        );
      },
    };
  }
  const start = () => ({
    log: vi.spyOn(console, 'error').mockImplementation(() => {}),
    monitor: createJobFailureMonitor(db()),
  });
  const summary = (log: Parameters<typeof records>[0]) => records(log, JOB).map((r) => [r.tenantId, r.level, r.count]);

  it('连续三个槽计次重试后正常返回：该租户计 1、2、3，恰好一条 alert，日志不含业务值', async () => {
    const { log, monitor } = start();
    const w = await world('jia5a3b2-retry3');
    for (let i = 0; i < 3; i++) await w.slot(monitor, recoverable);
    expect(summary(log)).toEqual([
      [w.tenantId, 'error', 1],
      [w.tenantId, 'error', 2],
      [w.tenantId, 'error', 3],
      [w.tenantId, 'alert', 3],
    ]);
    expect(records(log, JOB).map((r) => r.code)).toEqual(Array(4).fill('SERVICE_UNAVAILABLE'));
    expect(JSON.stringify(log.mock.calls)).not.toContain(fault.secret);
  });

  it('第 5 次计次（组以 EXECUTION_ERROR 收尾）同样上报；收尾后的槽无故障不再追加', async () => {
    const { log, monitor } = start();
    const w = await world('jia5a3b2-retry5');
    for (let i = 0; i < 5; i++) await w.slot(monitor, recoverable);
    expect(summary(log).map((r) => r[2])).toEqual([1, 2, 3, 3, 4, 5]);
    await w.slot(monitor, recoverable);
    expect(summary(log)).toHaveLength(6);
  });

  it('同一刻遇忙让出：不计失败，与其余正常返回的租户一样清零', async () => {
    const { log, monitor } = start();
    const w = await world('jia5a3b2-busy');
    for (let i = 0; i < 2; i++) await monitor.failure(JOB, w.tenantId, new Error('早先失败'));
    log.mockClear();
    await w.slot(monitor, busy);
    expect(summary(log)).toEqual([]);
    await monitor.failure(JOB, w.tenantId, new Error('再失败'));
    expect(summary(log)).toEqual([[w.tenantId, 'error', 1]]);
  });

  it('计次租户之外的健康租户照常清零', async () => {
    const { log, monitor } = start();
    const w = await world('jia5a3b2-healthy');
    const healthy = tenants[0]!;
    for (let i = 0; i < 2; i++) await monitor.failure(JOB, healthy, new Error('早先失败'));
    log.mockClear();
    await w.slot(monitor, recoverable);
    await monitor.failure(JOB, healthy, new Error('再失败'));
    expect(summary(log)).toEqual([
      [w.tenantId, 'error', 1],
      [healthy, 'error', 1],
    ]);
  });
});

describe('AC-DEP-jia5a3b2 定时器接线：四个任务都经同一 monitor 上报', () => {
  it('同一租户在转正 / 考核 / 退休 / 组织调整各抛一次，各记一条以任务名区分的失败', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const monitor = createJobFailureMonitor(db());
    const failure = vi.spyOn(monitor, 'failure');
    fault.tenantId = lastTenant();
    const run = async () => ({ runs: [] });
    const scheduler = startEmploymentActivationScheduler(db(), {
      intervalMs: 60_000,
      clock,
      onError() {},
      monitor,
      run,
    });
    await scheduler.stop();
    const jobs = ['employment.auto-regularization', 'employment.auto-assessment', 'employment.retirement'];
    const slot = Math.floor(clock().getTime() / 60_000) * 60_000;
    for (const job of [...jobs, 'org-adjustment.execution']) {
      expect(records(log, job).map((r) => [r.tenantId, r.count])).toEqual([[fault.tenantId, 1]]);
      // 四个任务各登记一次，且都带同一个时间槽号（同槽多实例只登记一次的前提）
      expect(failure.mock.calls.filter(([j]) => j === job).map(([, t, , s]) => [t, s])).toEqual([
        [fault.tenantId, slot],
      ]);
    }
  });
});
