/**
 * BE-16 16a-3b2 P2-5：准备事项定时作业的退避持久化在阶段行上，带阶段版本（prep_epoch）与尝试标识（prep_failures）。
 * 改期 / 取消后旧尝试的记账不得回写；多实例并发只记一次；换一个调度器实例（等同进程重启）后退避仍在。
 * 作业失败用“发起内核抛错”模拟；“旧尝试”靠数据库句柄代理：失败回滚后、记账事务开始前先让改期 / 取消经真实接口落地。
 */
import { sql, withTenant, type Db } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import type * as PreparationLaunch from '../../apps/api/src/modules/onboarding/preparation-launch.js';
import { entryAction } from './AC-EN-BE2a-support.js';
import { prepWorld, type PrepWorld } from './AC-EN-BE16-06-support.js';

type LaunchModule = typeof PreparationLaunch;
// 故障只对指定租户生效：同一测试文件共用一个库，别的用例遗留的租户不应被牵连
const fault = vi.hoisted(() => ({ tenant: '', calls: 0 }));
vi.mock('../../apps/api/src/modules/onboarding/preparation-launch.js', async (importOriginal) => {
  const original = await importOriginal<LaunchModule>();
  return {
    ...original,
    launchEntryPreparations: async (...args: Parameters<LaunchModule['launchEntryPreparations']>) => {
      if (args[1].tenantId === fault.tenant) fault.calls += 1;
      if (args[1].tenantId === fault.tenant) throw new Error('ZZ_BE16_LAUNCH_DOWN');
      return original.launchEntryPreparations(...args);
    },
  };
});

const testDb = useTestDb();
const ZZ = 'ZZ_BE16_BACKOFF_';

/** 失败回滚之后、下一个事务（记账）开始之前，先执行一次 hook：模拟别的实例 / HR 在这个空隙里落地改期或取消。 */
function interleave(db: Db, hook: () => Promise<void>): Db {
  const wrapped = Object.create(db) as Db;
  let failed = false;
  let done = false;
  wrapped.transaction = (async (fn: Parameters<Db['transaction']>[0], config?: Parameters<Db['transaction']>[1]) => {
    if (failed && !done) {
      done = true;
      await hook();
    }
    return db.transaction(fn, config).catch((error: unknown) => {
      failed = failed || (error instanceof Error && error.message === 'ZZ_BE16_LAUNCH_DOWN');
      throw error;
    });
  }) as Db['transaction'];
  return wrapped;
}

async function runScheduler(w: PrepWorld, db: Db = w.db) {
  const errors: unknown[] = [];
  await startEmploymentActivationScheduler(db, { clock: () => w.clock.now, onError: (e) => errors.push(e) }).stop();
  return errors;
}

const state = (w: PrepWorld) =>
  withTenant(w.db, w.tenant, async (tx) => {
    const [row] = rowsOf<{ epoch: number; failures: number; retryAt: string | null }>(
      await tx.execute(sql`SELECT prep_epoch AS epoch, prep_failures AS failures, prep_retry_at::text AS "retryAt"
        FROM onboarding_entry_cases WHERE tenant_id = ${w.tenant}`),
    );
    return row!;
  });

/** 到期当天，发起内核抛错；记账前阶段先被 hook 改期 / 取消。返回旧失败的上报与此刻阶段状态。 */
async function failedThenChanged(label: string, change: 'postpone' | 'cancel') {
  const w = await prepWorld(testDb().db, label);
  const a = await w.member(ZZ + label);
  await w.configure([{ kind: 'member', id: a.id }]);
  const entry = await w.pending(ZZ + label, '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  fault.tenant = w.tenant;
  const body = change === 'postpone' ? { effectiveDate: '2026-10-06' } : {};
  const hook = async () => void expect((await entryAction(w, entry.recordId, change, body)).status).toBe(200);
  const errors = await runScheduler(w, interleave(w.db, hook));
  fault.tenant = '';
  return { w, errors };
}

describe('AC-EN-02 P2-5（3b2）持久化退避带阶段版本与尝试标识', () => {
  it.each(['postpone', 'cancel'] as const)('改期 / 取消后旧失败次数与重试截止不回写：%s', async (change) => {
    const { w, errors } = await failedThenChanged('STALE_' + change.toUpperCase(), change);
    expect(errors.map(String)).toEqual([expect.stringContaining('未确认')]);
    expect(await state(w)).toMatchObject({ failures: 0, retryAt: null });
  });

  it('新配置立即发起的事项在改期后的下一轮就产生待办，不等旧退避到期', async () => {
    const { w } = await failedThenChanged('FRESH', 'postpone');
    expect(await runScheduler(w)).toEqual([]);
    expect((await w.tasks()).map((row) => row.status)).toEqual(['open']);
  });

  it('多实例并发失败只记一次；换调度器实例（重启）后退避仍在，到期才重试', async () => {
    const w = await prepWorld(testDb().db, 'ZZ_BE16_BACKOFF_MULTI');
    const a = await w.member(ZZ + 'MA');
    await w.configure([{ kind: 'member', id: a.id }]);
    await w.pending(ZZ + 'MULTI', '2026-10-08');
    w.clock.now = new Date('2026-10-05T12:00:00Z');
    fault.tenant = w.tenant;
    await Promise.all([runScheduler(w), runScheduler(w)]);
    expect(await state(w)).toMatchObject({ failures: 1, retryAt: expect.any(String) });
    const calls = fault.calls;
    // 新实例、30 秒后：退避未到期，不再进入发起内核
    w.clock.now = new Date('2026-10-05T12:00:30Z');
    await runScheduler(w);
    expect(fault.calls).toBe(calls);
    expect((await state(w)).failures).toBe(1);
    // 超过 2 分钟（失败退避基数 2 分钟）后重试，失败次数递增
    w.clock.now = new Date('2026-10-05T12:03:00Z');
    await runScheduler(w);
    expect(fault.calls).toBeGreaterThan(calls);
    expect((await state(w)).failures).toBe(2);
    fault.tenant = '';
    w.clock.now = new Date('2026-10-05T12:30:00Z');
    expect(await runScheduler(w)).toEqual([]);
    expect(await state(w)).toMatchObject({ failures: 0, retryAt: null });
    expect((await w.tasks()).map((row) => row.status)).toEqual(['open']);
  });
});
