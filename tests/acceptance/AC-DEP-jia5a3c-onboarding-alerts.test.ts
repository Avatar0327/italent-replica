import { randomUUID } from 'node:crypto';
import { createTenant } from '@italent/db';
import type * as DbModule from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createJobFailureMonitor } from '../../apps/api/src/job-failure-alert.js';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { monitoredSlot } from '../../apps/api/src/modules/employment/slot-monitor.js';
import { runCollectionCreationSlot } from '../../apps/api/src/modules/onboarding/collection-jobs.js';
import { runIntegrationOpeningSlot } from '../../apps/api/src/modules/onboarding/integration-task-scheduler.js';
import {
  runIntegrationProcessReceiptSlot,
  runIntegrationReceiptSlot,
} from '../../apps/api/src/modules/onboarding/integration-process-receipts.js';
import { runMaterialReminderSlot } from '../../apps/api/src/modules/onboarding/material-work-reminders.js';
import { runPreparationSlot } from '../../apps/api/src/modules/onboarding/preparation-remind.js';
import { runWelcomeLetterSlot } from '../../apps/api/src/modules/onboarding/welcome-jobs.js';

// 只对“故障租户”换掉 withTenant：consume 模式下第 1 次调用（候选翻页）返回一条合成候选，第 2 次（处理候选）抛错，
// 之后返回空页；fetch 模式下每次都抛错。其他租户走真实实现。
const fault = vi.hoisted(() => ({
  tenant: '',
  mode: 'consume' as 'consume' | 'fetch',
  calls: new Map<string, number>(),
}));
vi.mock('@italent/db', async (importOriginal) => {
  const original = await importOriginal<typeof DbModule>();
  const uuid = '00000000-0000-4000-8000-000000000001';
  const candidate = {
    id: uuid,
    caseId: uuid,
    eventId: uuid,
    employeeId: uuid,
    staffId: uuid,
    startOn: '2026-12-02',
    nextOn: '2026-12-02',
  };
  return {
    ...original,
    withTenant: (...args: Parameters<typeof original.withTenant>) => {
      // 监控自己写计数表也走 withTenant，不能被故障注入影响
      if (args[1] !== fault.tenant || new Error().stack?.includes('job-failure-alert'))
        return original.withTenant(...args);
      // 计数按调用它的槽函数分开（栈里的 runXxxSlot），一次调度能让七个槽各走一遍
      const slot = /(run\w+Slot)/.exec(new Error().stack ?? '')?.[1] ?? '?';
      const call = (fault.calls.get(slot) ?? 0) + 1;
      fault.calls.set(slot, call);
      if (fault.mode === 'consume' && call !== 2) return Promise.resolve(call === 1 ? [candidate] : []);
      return Promise.reject(new Error(SECRET));
    },
  };
});
vi.mock('../../apps/api/src/modules/employment/auto-regularization-scheduler.js', () => ({
  runAutoRegularizationSlot: async () => {},
}));
vi.mock('../../apps/api/src/modules/employment/auto-assessment-scheduler.js', () => ({
  runAutoAssessmentSlot: async () => {},
}));
vi.mock('../../apps/api/src/modules/employment/retirement-scheduler.js', () => ({ runRetirementSlot: async () => {} }));
vi.mock('../../apps/api/src/modules/org-adjustment/execution-runner.js', () => ({
  runOrgAdjustmentSlot: async () => {},
}));

const SECRET = 'EMP-合成员工号-9527';
const JOBS = [
  'onboarding.collection-creation',
  'onboarding.welcome-letter',
  'onboarding.preparation',
  'onboarding.integration-opening',
  'onboarding.integration-receipt',
  'onboarding.integration-process-receipt',
  'onboarding.material-reminder',
];
// 租户时区 06:30：材料提醒（06 点窗口）与融入任务开启（06:30 后）都在窗口内
const clock = () => new Date('2026-12-01T22:30:00Z');
const testDb = useTestDb();
let a: string;
let b: string;
beforeEach(async () => {
  const seed = () =>
    createTenant(testDb().db, { code: randomUUID(), name: '告警租户' }, { actorUserId: null, commandId: randomUUID() });
  [a, b] = [(await seed()).id, (await seed()).id];
  Object.assign(fault, { tenant: a, mode: 'consume', calls: new Map() });
});
afterEach(() => (vi.restoreAllMocks(), vi.unstubAllEnvs()));

const records = (log: { mock: { calls: unknown[][] } }) =>
  log.mock.calls.map(([line]) => JSON.parse(line as string)).filter((r) => String(r.event).startsWith('job.failure'));
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

describe('AC-DEP-jia5a3c onboarding 定时槽接入失败告警', () => {
  it('七个槽各用固定任务名逐租户上报：只带错误码、连续三次恰一条 alert、没出错的租户清零且互不影响', async () => {
    const log = quiet();
    const monitor = createJobFailureMonitor(testDb().db);
    for (const job of JOBS) await monitor.failure(job, b, new Error('早先失败')); // 本槽正常结束应被清零
    for (let round = 1; round <= 3; round++) {
      fault.calls.clear();
      const scheduler = startEmploymentActivationScheduler(testDb().db, {
        intervalMs: 60_000,
        clock,
        onError: () => {},
        monitor,
        run: async () => ({ runs: [] }),
      });
      await scheduler.stop();
    }
    const seen = records(log).filter((r) => JOBS.includes(r.job));
    for (const job of JOBS) {
      const mine = seen.filter((r) => r.job === job && r.tenantId === a);
      expect(mine.map((r) => [r.level ?? 'error', r.count])).toEqual([
        ['error', 1],
        ['error', 2],
        ['error', 3],
        ['alert', 3],
      ]);
      expect(seen.some((r) => r.job === job && r.tenantId === null)).toBe(false);
      await monitor.failure(job, b, new Error('再失败')); // b 已被清零，计数从 1 重来
    }
    expect(JSON.stringify(seen)).not.toContain(SECRET);
    // b 的 7 条早先失败和 7 条再失败都是第 1 次：中间被本槽清零
    const ofB = records(log).filter((r) => r.tenantId === b && JOBS.includes(r.job));
    expect(ofB.map((r) => r.count)).toEqual(Array(14).fill(1));
  });

  const slots = {
    [JOBS[0]!]: runCollectionCreationSlot,
    [JOBS[1]!]: runWelcomeLetterSlot,
    [JOBS[2]!]: runPreparationSlot,
    [JOBS[3]!]: runIntegrationOpeningSlot,
    [JOBS[4]!]: runIntegrationReceiptSlot,
    [JOBS[5]!]: runIntegrationProcessReceiptSlot,
    [JOBS[6]!]: runMaterialReminderSlot,
  };
  it.each(Object.entries(slots))('%s：候选翻页本身失败也归到该租户，不当平台级', async (job, slot) => {
    fault.mode = 'fetch';
    const log = quiet();
    const monitor = createJobFailureMonitor(testDb().db);
    const unique = `${job}.${randomUUID()}`;
    await monitoredSlot(
      testDb().db,
      monitor,
      unique,
      () => {},
      async (fail) => slot(testDb().db, clock, fail),
    ).catch(() => {});
    expect(records(log).map((r) => [r.job, r.tenantId, r.code, r.count])).toEqual([[unique, a, 'INTERNAL_ERROR', 1]]);
  });

  it('准备事项预算用完提前退出返回 partial：没处理到的租户不清零；正常结束仍清零', async () => {
    quiet();
    const monitor = createJobFailureMonitor(testDb().db);
    const job = `onboarding.preparation.${randomUUID()}`;
    const run = (budgetUsed: boolean) => {
      fault.calls.clear();
      const now = vi.spyOn(Date, 'now');
      let t = 0;
      now.mockImplementation(() => (t += budgetUsed ? 40_000 : 0));
      return monitoredSlot(
        testDb().db,
        monitor,
        job,
        () => {},
        (fail) => runPreparationSlot(testDb().db, clock, fail),
      ).finally(() => now.mockRestore());
    };
    const failB = async () => {
      const log = quiet();
      await monitor.failure(job, b, new Error('x'));
      return records(log).at(-1)!.count;
    };
    await monitor.failure(job, b, new Error('x'));
    await run(true);
    expect(await failB()).toBe(2); // 提前退出：b 的计数没被清零
    fault.tenant = randomUUID(); // 没有故障租户，预算充足，正常结束
    await run(false);
    expect(await failB()).toBe(1);
  });
});
