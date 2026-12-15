import { randomUUID } from 'node:crypto';
import { createTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Reg from '../../apps/api/src/modules/employment/auto-regularization-rules.js';
import type * as Assess from '../../apps/api/src/modules/employment/auto-assessment-rules.js';
import { createJobFailureMonitor } from '../../apps/api/src/job-failure-alert.js';
import { runAutoAssessmentSlot } from '../../apps/api/src/modules/employment/auto-assessment-scheduler.js';
import { runAutoRegularizationSlot } from '../../apps/api/src/modules/employment/auto-regularization-scheduler.js';

// 在“按租户读总开关”这一步抛带登记错误码的异常；错误消息里放业务值，断言它不进日志
const fault = vi.hoisted(() => ({
  secret: 'EMP-合成员工号-9527',
  tenantId: null as string | null,
  hit(tenantId: unknown) {
    if (tenantId !== this.tenantId) return;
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
afterEach(() => (vi.restoreAllMocks(), (fault.tenantId = null)));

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
});
