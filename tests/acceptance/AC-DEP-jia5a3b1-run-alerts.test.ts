import { randomUUID } from 'node:crypto';
import { createTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Db from '@italent/db';
import type * as Reg from '../../apps/api/src/modules/employment/auto-regularization-rules.js';
import type * as Assess from '../../apps/api/src/modules/employment/auto-assessment-rules.js';
import type * as AssessRun from '../../apps/api/src/modules/employment/auto-assessment.js';
import type * as RegRun from '../../apps/api/src/modules/employment/auto-regularization.js';
import type * as Locks from '../../apps/api/src/modules/employment/transfer-locks.js';
import { createJobFailureMonitor } from '../../apps/api/src/job-failure-alert.js';
import { runAutoAssessmentSlot } from '../../apps/api/src/modules/employment/auto-assessment-scheduler.js';
import { runAutoRegularizationSlot } from '../../apps/api/src/modules/employment/auto-regularization-scheduler.js';

// 在“按租户读总开关”这一步抛带登记错误码的异常；错误消息里放业务值，断言它不进日志
// employeeFail：这些租户注入“一名员工处理失败”（读开关 / 规则 / 候选 / 办理四处替身），不碰业务表
// beforeLedger：运行结果登记前的等待点（事务之外），用来让“另一实例”在本实例扫描结束、登记之前先登记
const fault = vi.hoisted(() => ({
  secret: 'EMP-合成员工号-9527',
  employee: '00000000-0000-4000-8000-0000000000e1',
  tenantId: null as string | null,
  employeeFail: new Set<string>(),
  busy: false,
  gate: null as Promise<void> | null,
  entered: null as (() => void) | null,
  hit(tenantId: unknown) {
    if (tenantId !== this.tenantId) return;
    throw Object.assign(new Error(this.secret), { code: 'SERVICE_UNAVAILABLE' });
  },
  failing: (tenantId: unknown) => fault.employeeFail.has(tenantId as string),
  async beforeLedger(commandId: string) {
    if (!this.gate || !commandId.startsWith('emp-auto-')) return;
    this.entered?.();
    await this.gate;
  },
  boom: () => {
    throw Object.assign(new Error(fault.secret), { code: 'SERVICE_UNAVAILABLE' });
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
vi.mock('../../apps/api/src/modules/employment/auto-regularization-rules.js', async (load) => {
  const m = await load<typeof Reg>();
  return {
    ...m,
    readAutoRegularizationEnabled: async (...a: Parameters<typeof m.readAutoRegularizationEnabled>) => (
      fault.hit(a[1]),
      fault.failing(a[1]) || m.readAutoRegularizationEnabled(...a)
    ),
    loadEnabledAutoRegularizationRules: async (...a: Parameters<typeof m.loadEnabledAutoRegularizationRules>) =>
      fault.failing(a[1]) ? [{} as never] : m.loadEnabledAutoRegularizationRules(...a),
  };
});
vi.mock('../../apps/api/src/modules/employment/auto-regularization.js', async (load) => {
  const m = await load<typeof RegRun>();
  return {
    ...m,
    autoRegularizationCandidates: async (...a: Parameters<typeof m.autoRegularizationCandidates>) =>
      fault.failing(a[1]) ? [fault.employee] : m.autoRegularizationCandidates(...a),
    autoRegularizeEmployee: async (...a: Parameters<typeof m.autoRegularizeEmployee>) =>
      fault.failing(a[1].tenantId) ? fault.boom() : m.autoRegularizeEmployee(...a),
  };
});
vi.mock('../../apps/api/src/modules/employment/auto-assessment-rules.js', async (load) => {
  const m = await load<typeof Assess>();
  return {
    ...m,
    readAutoAssessmentEnabled: async (...a: Parameters<typeof m.readAutoAssessmentEnabled>) => (
      fault.hit(a[1]),
      fault.failing(a[1]) || m.readAutoAssessmentEnabled(...a)
    ),
    loadEnabledAutoAssessmentRules: async (...a: Parameters<typeof m.loadEnabledAutoAssessmentRules>) =>
      fault.failing(a[1]) ? [{} as never] : m.loadEnabledAutoAssessmentRules(...a),
  };
});
vi.mock('../../apps/api/src/modules/employment/auto-assessment.js', async (load) => {
  const m = await load<typeof AssessRun>();
  return {
    ...m,
    autoAssessEmployee: async (...a: Parameters<typeof m.autoAssessEmployee>) =>
      fault.failing(a[1].tenantId) ? fault.boom() : m.autoAssessEmployee(...a),
  };
});
vi.mock('../../apps/api/src/modules/employment/transfer-locks.js', async (load) => {
  const m = await load<typeof Locks>();
  return {
    ...m,
    lockTransferParticipants: async (...a: Parameters<typeof m.lockTransferParticipants>) =>
      fault.failing(a[1].tenantId) ? (fault.busy ? 'busy' : 'ok') : m.lockTransferParticipants(...a),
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
    name: '自动转正',
    job: 'employment.auto-regularization',
    call: (s: number, e: (x: unknown) => void, monitor: Monitor) =>
      runAutoRegularizationSlot(db(), s, clock, e, { monitor }),
  },
  {
    name: '自动考核',
    job: 'employment.auto-assessment',
    call: (s: number, e: (x: unknown) => void, monitor: Monitor) =>
      runAutoAssessmentSlot(db(), s, clock, e, { monitor }),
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
  Object.assign(fault, { tenantId: null, busy: false, gate: null, entered: null });
  fault.employeeFail.clear();
});

const records = (log: { mock: { calls: unknown[][] } }, job: string) =>
  log.mock.calls
    .map(([line]) => JSON.parse(line as string))
    .filter((r) => r.job === job && String(r.event).startsWith('job.failure'));
// 最后一个（按 id 升序）新建租户：它之前的租户都已先被处理，覆盖“中途失败”
const lastTenant = () => [...tenants].sort().at(-1)!;

describe.each(CASES)('AC-DEP-jia5a3b1 $name 接入失败告警', (c) => {
  const start = () => ({
    log: vi.spyOn(console, 'error').mockImplementation(() => {}),
    monitor: createJobFailureMonitor(db()),
  });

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

  it('同一槽重复失败三次只记一次（槽号透传给公共监控）', async () => {
    const { log, monitor } = start();
    fault.tenantId = lastTenant();
    const slot = nextSlot();
    for (let i = 0; i < 3; i++) await c.call(slot, () => {}, monitor);
    expect(records(log, c.job).map((r) => r.count)).toEqual([1]);
  });

  it('提前退出：后序租户预置的失败计数不被清零', async () => {
    const { log, monitor } = start();
    const [, b, z] = [...tenants].sort() as [string, string, string];
    for (let i = 0; i < 2; i++) await monitor.failure(c.job, z, new Error('早先失败'));
    log.mockClear();
    fault.tenantId = b; // b 抛错，排在后面的 z 没被处理
    await c.call(nextSlot(), () => {}, monitor);
    await monitor.failure(c.job, z, new Error('再失败'));
    expect(records(log, c.job).map((r) => [r.tenantId, r.count])).toEqual([
      [b, 1],
      [z, 3],
      [z, 3],
    ]);
  });

  it('P2-1 前序租户 a 员工失败后租户 b 抛错：a 的失败仍上报（2→3 恰好一次 alert），b 计一次，z 不清零', async () => {
    const { log, monitor } = start();
    const [a, b, z] = [...tenants].sort() as [string, string, string];
    for (const t of [a, a, z, z]) await monitor.failure(c.job, t, new Error('早先失败'));
    log.mockClear();
    fault.employeeFail.add(a);
    fault.tenantId = b;
    await c.call(nextSlot(), () => {}, monitor);
    await monitor.failure(c.job, z, new Error('再失败')); // z 没被处理，计数仍是 2 → 3
    expect(records(log, c.job).map((r) => [r.tenantId, r.level, r.count])).toEqual([
      [a, 'error', 3],
      [a, 'alert', 3],
      [b, 'error', 1],
      [z, 'error', 3],
      [z, 'alert', 3],
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(fault.secret);
  });

  it('P2-2 同槽另一实例先登记无错误结果：本实例的真实失败不丢（2→3 恰好一次 alert），再次重放不重复计数', async () => {
    const { log, monitor } = start();
    const a = [...tenants].sort()[0]!;
    for (let i = 0; i < 2; i++) await monitor.failure(c.job, a, new Error('早先失败'));
    log.mockClear();
    fault.employeeFail.add(a);
    let release!: () => void;
    fault.gate = new Promise<void>((resolve) => (release = resolve));
    const entered = new Promise<void>((resolve) => (fault.entered = resolve));
    const slot = nextSlot();
    const x = c.call(slot, () => {}, monitor); // 实例甲：扫描出失败，登记前被拦住
    await entered;
    fault.busy = true; // 实例乙：转正是批次已被占用；考核是员工锁忙
    fault.gate = null;
    await c.call(slot, () => {}, monitor);
    release();
    await x;
    const seen = () => records(log, c.job).map((r) => [r.tenantId, r.level, r.count]);
    expect(seen()).toEqual([
      [a, 'error', 3],
      [a, 'alert', 3],
    ]);
    await c.call(slot, () => {}, monitor); // 同槽重放
    expect(seen()).toHaveLength(2);
  });
});

describe('AC-DEP-jia5a3b1 汇总型失败按租户逐个上报', () => {
  const erred = (tenantId: string) => ({
    tenantId,
    errors: [{ employeeId: fault.secret, code: 'SERVICE_UNAVAILABLE' }],
  });
  const AGG = [
    { name: '自动转正', job: 'employment.auto-regularization', slot: runAutoRegularizationSlot },
    { name: '自动考核', job: 'employment.auto-assessment', slot: runAutoAssessmentSlot },
  ] as const;

  it.each(AGG)('$name：只有出错的租户计一次，且日志与 onError 不含业务值', async (agg) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const [a, b, c] = tenants as [string, string, string];
    const monitor = createJobFailureMonitor(db());
    await monitor.failure(agg.job, c, new Error('早先失败'));
    log.mockClear();
    const onError = vi.fn();
    const run = async () => ({ runs: [erred(b), { tenantId: a, errors: [] }] });
    await (agg.slot as (...args: unknown[]) => Promise<void>)(db(), nextSlot(), clock, onError, { monitor, run });
    expect(records(log, agg.job).map((r) => [r.tenantId, r.code, r.count])).toEqual([[b, 'SERVICE_UNAVAILABLE', 1]]);
    expect(JSON.stringify(log.mock.calls) + onError.mock.calls.map(String)).not.toContain(fault.secret);
    await monitor.failure(agg.job, c, new Error('再失败')); // 没出错的租户 c 已被清零
    expect(records(log, agg.job).at(-1)).toMatchObject({ tenantId: c, count: 1 });
  });

  it.each(AGG)('$name：两个失败租户、其一有两个不同码：各上报首码、各计一次', async (agg) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const [a, b] = tenants as [string, string, string];
    const monitor = createJobFailureMonitor(db());
    const two = { tenantId: a, errors: [{ employeeId: 'e1', code: 'VALIDATION_FAILED' }, ...erred(a).errors] };
    const run = async () => ({ runs: [two, erred(b)] });
    await (agg.slot as (...args: unknown[]) => Promise<void>)(db(), nextSlot(), clock, () => {}, { monitor, run });
    expect(records(log, agg.job).map((r) => [r.tenantId, r.code, r.count])).toEqual([
      [a, 'VALIDATION_FAILED', 1],
      [b, 'SERVICE_UNAVAILABLE', 1],
    ]);
  });
});
