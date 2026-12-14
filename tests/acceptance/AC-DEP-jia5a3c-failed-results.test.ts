/**
 * 甲-5a-3c 第 2 轮 P2-2：外层事务正常提交、但内部作业有明确失败结果的两条路径，也要按租户向监控登记：
 * - 采集创建：保存点内失败回滚，作业记 failed 并退避；
 * - 准备事项：到期事项缺办理人，发起内核返回 failed 回执，阶段记 prep_failures 并退避。
 * 预置连续失败 2 个时间槽，本槽（第 3 槽）计 3 并恰好告警一次；没出错的租户在同一槽成功清零。
 */
import { randomUUID } from 'node:crypto';
import { createTenant, eq, onboardingCollectionJobs, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as CollectionTasks from '../../apps/api/src/modules/onboarding/collection-tasks.js';
import { createJobFailureMonitor } from '../../apps/api/src/job-failure-alert.js';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { prepWorld } from './AC-EN-BE16-06-support.js';
import { addPending, entryWorld } from './AC-EN-BE2a-support.js';

const boom = vi.hoisted(() => ({ on: false }));
vi.mock('../../apps/api/src/modules/onboarding/collection-tasks.js', async (importOriginal) => {
  const original = await importOriginal<typeof CollectionTasks>();
  return {
    ...original,
    startCollection: async (...args: Parameters<typeof original.startCollection>) => {
      if (boom.on) throw new Error('EMP-合成员工号-9527'); // 保存点内的存储异常
      return original.startCollection(...args);
    },
  };
});

const SLOT = 60_000;
const testDb = useTestDb();
afterEach(() => ((boom.on = false), vi.restoreAllMocks()));

const records = (log: { mock: { calls: unknown[][] } }, job: string) =>
  log.mock.calls
    .map(([line]) => JSON.parse(line as string))
    .filter((r) => r.event === 'job.failure' && r.level === 'error' && r.job === job);

/** 预置：租户 tenant 已连续失败 2 个槽、健康租户有 1 次早先失败；跑本槽后核对计数与告警。 */
async function expectThirdSlot(job: string, tenant: string, at: Date, errors: unknown[]) {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const monitor = createJobFailureMonitor(testDb().db);
  const healthy = (
    await createTenant(
      testDb().db,
      { code: randomUUID(), name: '健康租户' },
      { actorUserId: null, commandId: randomUUID() },
    )
  ).id;
  const slot = Math.floor(at.getTime() / SLOT) * SLOT;
  await monitor.failure(job, healthy, new Error('早先失败'));
  for (const back of [2, 1]) await monitor.failure(job, tenant, new Error('x'), slot - back * SLOT);
  log.mockClear();
  const scheduler = startEmploymentActivationScheduler(testDb().db, {
    intervalMs: SLOT,
    clock: () => at,
    onError: (error) => errors.push(error),
    monitor,
    run: async () => ({ runs: [] }),
  });
  await scheduler.stop();
  expect(records(log, job).map((r) => [r.tenantId, r.count])).toEqual([[tenant, 3]]);
  const alerts = log.mock.calls
    .map(([line]) => JSON.parse(line as string))
    .filter((r) => r.level === 'alert' && r.job === job);
  expect(alerts.map((r) => [r.tenantId, r.count])).toEqual([[tenant, 3]]);
  log.mockClear();
  await monitor.failure(job, healthy, new Error('再失败')); // 健康租户本槽已清零，从 1 重来
  expect(records(log, job).map((r) => [r.tenantId, r.count])).toEqual([[healthy, 1]]);
}

describe('AC-DEP-jia5a3c 作业内部失败结果也向监控登记', () => {
  it('采集创建：保存点内失败回滚、作业记 failed 并退避时，按租户登记；第三槽计 3 且恰好告警一次', async () => {
    const w = await entryWorld(testDb().db, 'ZZ_JIA5A3C_COLLECT');
    const tenant = w.session.tenant.id;
    const entry = await addPending(w, '2026-10-20', 'ZZ_JIA5A3C_COLLECT_E');
    boom.on = true;
    const errors: unknown[] = [];
    await expectThirdSlot('onboarding.collection-creation', tenant, new Date('2026-10-03T12:00:00Z'), errors);
    // 既有语义不变：作业记 failed、尝试 1 次，且只上报一次
    const [job] = await withTenant(testDb().db, tenant, (tx) =>
      tx.select().from(onboardingCollectionJobs).where(eq(onboardingCollectionJobs.tenantId, tenant)),
    );
    expect(job).toMatchObject({ status: 'failed', attempts: 1, reason: 'INTERNAL_ERROR' });
    expect(entry.employee.id).toBeTruthy();
    expect(JSON.stringify(errors)).not.toContain('9527');
  });

  it('准备事项：到期事项缺办理人（发起内核返回 failed 回执）时，按租户登记；第三槽计 3 且恰好告警一次', async () => {
    const w = await prepWorld(testDb().db, 'ZZ_JIA5A3C_PREP');
    await w.configure([{ kind: 'direct_manager' }]); // 员工没有直属上级：无办理人
    await w.pending('ZZ_JIA5A3C_PREP_E', '2026-10-08');
    await expectThirdSlot('onboarding.preparation', w.tenant, new Date('2026-10-05T12:00:00Z'), []);
    expect(await w.tasks()).toEqual([]); // 没生成待办，阶段退避等下一轮
  });
});
