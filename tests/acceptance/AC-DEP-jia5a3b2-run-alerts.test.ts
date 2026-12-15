import { randomUUID } from 'node:crypto';
import { createTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Reg from '../../apps/api/src/modules/employment/auto-regularization-rules.js';
import type * as Assess from '../../apps/api/src/modules/employment/auto-assessment-rules.js';
import type * as Retire from '../../apps/api/src/modules/employment/retirement-compute.js';
import type * as Lease from '../../apps/api/src/modules/org-adjustment/runner-lease.js';
import { ERROR_STATUS } from '../../apps/api/src/errors.js';
import { createJobFailureMonitor } from '../../apps/api/src/job-failure-alert.js';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { runRetirementSlot } from '../../apps/api/src/modules/employment/retirement-scheduler.js';
import { runOrgAdjustmentSlot } from '../../apps/api/src/modules/org-adjustment/execution-runner.js';

// 在各 run 函数“按租户读总开关 / 查未结执行”这一步抛带登记错误码的异常；错误消息里放业务值，断言它不进日志
const fault = vi.hoisted(() => ({
  secret: 'EMP-合成员工号-9527',
  tenantId: null as string | null,
  purpose: null as string | null,
  hit(tenantId: unknown, purpose?: unknown) {
    if (tenantId !== this.tenantId || (this.purpose && purpose !== this.purpose)) return;
    throw Object.assign(new Error(this.secret), { code: 'SERVICE_UNAVAILABLE' });
  },
}));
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
    readRetirementSwitch: (...a: Parameters<typeof m.readRetirementSwitch>) => (
      fault.hit(a[1], a[2]),
      m.readRetirementSwitch(...a)
    ),
  };
});
vi.mock('../../apps/api/src/modules/org-adjustment/runner-lease.js', async (load) => {
  const m = await load<typeof Lease>();
  return {
    ...m,
    hasOpenExecution: (...a: Parameters<typeof m.hasOpenExecution>) => (fault.hit(a[1]), m.hasOpenExecution(...a)),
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
afterEach(() => (vi.restoreAllMocks(), (fault.tenantId = null), (fault.purpose = null)));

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
  const failed = { aborted: false, failed: [{ employeeId: fault.secret, reason: fault.secret }] };

  it.each([
    ['租约中止', [aborted], 'RETIREMENT_BATCH_ABORTED'],
    ['有员工处理失败', [failed], 'RETIREMENT_BATCH_FAILED'],
    ['两批次都失败只计一次', [aborted, failed], 'RETIREMENT_BATCH_ABORTED'],
  ] as const)('%s：只有出错的租户计一次，带登记错误码，日志与 onError 不含业务值', async (_n, purposes, code) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const [a, b, c] = tenants as [string, string, string];
    const job = 'employment.retirement';
    const monitor = createJobFailureMonitor(db());
    await monitor.failure(job, c, new Error('早先失败'));
    log.mockClear();
    const onError = vi.fn();
    const run = async () => ({ runs: [...retire(b, [...purposes]).runs, { tenantId: a, purposes: [] }] });
    await runRetirementSlot(db(), nextSlot(), clock, onError, { monitor, run } as never);
    expect(records(log, job).map((r) => [r.tenantId, r.code, r.count])).toEqual([[b, code, 1]]);
    expect(JSON.stringify(log.mock.calls) + onError.mock.calls.map(String)).not.toContain(fault.secret);
    await monitor.failure(job, c, new Error('再失败')); // 没出错的租户 c 已被清零
    expect(records(log, job).at(-1)).toMatchObject({ tenantId: c, count: 1 });
  });

  it('两个退休错误码已登记（告警日志不再落成 INTERNAL_ERROR）', () => {
    expect(Object.keys(ERROR_STATUS)).toEqual(
      expect.arrayContaining(['RETIREMENT_BATCH_ABORTED', 'RETIREMENT_BATCH_FAILED']),
    );
  });
});

describe('AC-DEP-jia5a3b2 组织调整一个租户抛错不影响其余租户', () => {
  it('故障租户上报，其余租户照常成功清零', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const monitor = createJobFailureMonitor(db());
    const [a, b] = tenants as [string, string, string];
    await monitor.failure('org-adjustment.execution', b, new Error('早先失败'));
    fault.tenantId = a;
    await runOrgAdjustmentSlot(db(), clock, () => {}, {}, { monitor, slot: nextSlot() });
    fault.tenantId = null;
    await monitor.failure('org-adjustment.execution', b, new Error('再失败'), nextSlot());
    const counts = (id: string) =>
      records(log, 'org-adjustment.execution')
        .filter((r) => r.tenantId === id)
        .map((r) => r.count);
    expect([counts(a), counts(b)]).toEqual([[1], [1, 1]]);
  });
});

describe('AC-DEP-jia5a3b2 定时器接线：四个任务都经同一 monitor 上报', () => {
  it('同一租户在转正 / 考核 / 退休 / 组织调整各抛一次，各记一条以任务名区分的失败', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const monitor = createJobFailureMonitor(db());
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
    for (const job of [...jobs, 'org-adjustment.execution']) {
      expect(records(log, job).map((r) => [r.tenantId, r.count])).toEqual([[fault.tenantId, 1]]);
    }
  });
});
