/**
 * BE-16 16a-3b2 第 2 轮 P2-2：准备事项定时作业的尝试认领（真 PG 双会话屏障，普通角色 app_owner 也要通过）。
 * - 迟到的旧快照不得覆盖另一实例已提交的成功（旧失败回写 / 重复执行）；
 * - 阶段行正被别的事务持有时，作业不得先执行再丢掉结果：未抢到就不执行，释放后下一轮照常处理并记账；
 * - 作业所在会话被终止（等同进程被杀）后，新调度器实例当轮即可续跑，不被没记账的“失败”挡住。
 */
import { createPgDb, sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import { runPreparationSlot } from '../../apps/api/src/modules/onboarding/preparation-remind.js';
import type * as TryLock from '../../apps/api/src/modules/onboarding/employee-try-lock.js';
import type * as PreparationLaunch from '../../apps/api/src/modules/onboarding/preparation-launch.js';
import { prepWorld, type PrepWorld } from './AC-EN-BE16-06-support.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const probe = vi.hoisted(() => ({
  tenant: '',
  mode: 'ok' as 'ok' | 'throw' | 'hang',
  calls: 0,
  pid: 0,
  entered: undefined as undefined | (() => void),
  gate: undefined as undefined | Promise<void>,
  beforeLock: undefined as undefined | (() => Promise<void>),
}));
vi.mock('../../apps/api/src/modules/onboarding/preparation-launch.js', async (importOriginal) => {
  const original = await importOriginal<typeof PreparationLaunch>();
  return {
    ...original,
    launchEntryPreparations: async (...args: Parameters<typeof PreparationLaunch.launchEntryPreparations>) => {
      if (args[1].tenantId !== probe.tenant) return original.launchEntryPreparations(...args);
      probe.calls += 1;
      if (probe.mode === 'throw') throw new Error('ZZ_BE16_LAUNCH_DOWN');
      if (probe.mode === 'hang') {
        probe.pid = rowsOf<{ pid: number }>(await args[0].execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid;
        probe.entered?.();
        await probe.gate;
      }
      return original.launchEntryPreparations(...args);
    },
  };
});
vi.mock('../../apps/api/src/modules/onboarding/employee-try-lock.js', async (importOriginal) => {
  const original = await importOriginal<typeof TryLock>();
  return {
    ...original,
    tryLockEmployee: async (...args: Parameters<typeof TryLock.tryLockEmployee>) => {
      const hook = probe.beforeLock;
      probe.beforeLock = undefined;
      await hook?.();
      return original.tryLockEmployee(...args);
    },
  };
});

const testDb = useTestDb();
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

const slot = (w: PrepWorld, onError: (e: unknown) => void = () => undefined) =>
  runPreparationSlot(w.db, () => w.clock.now, onError);
const state = (w: PrepWorld) =>
  withTenant(w.db, w.tenant, async (tx) => {
    const [row] = rowsOf<{ failures: number; retryAt: string | null }>(
      await tx.execute(sql`SELECT prep_failures AS failures, prep_retry_at::text AS "retryAt"
        FROM onboarding_entry_cases WHERE tenant_id = ${w.tenant}`),
    );
    return row!;
  });

async function dueWorld(label: string) {
  const w = await prepWorld(testDb().db, label);
  const a = await w.member(label + '_A');
  await w.configure([{ kind: 'member', id: a.id }]);
  const entry = await w.pending(label, '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  Object.assign(probe, { tenant: w.tenant, mode: 'ok', calls: 0, beforeLock: undefined, gate: undefined });
  return { w, entry };
}

run('AC-EN-BE16-06 P2-2 准备事项作业的尝试认领（真 PostgreSQL）', () => {
  it('旧快照迟到：另一实例已提交成功，旧快照既不重复执行也不把成功改成失败', async () => {
    const { w } = await dueWorld('ZZ_BE16_CLAIM_STALE');
    // 实例 B 已读到候选快照、尚未取员工锁时，实例 A 整轮跑完并成功
    probe.beforeLock = async () => {
      await slot(w);
      probe.mode = 'throw';
    };
    await slot(w);
    expect(probe.calls).toBe(1);
    expect(await state(w)).toMatchObject({ failures: 0, retryAt: null });
    expect((await w.tasks()).map((row) => row.status)).toEqual(['open']);
  });

  it('阶段行被别的事务持有：不执行作业；释放后下一轮照常执行并记下退避', async () => {
    const { w } = await dueWorld('ZZ_BE16_CLAIM_HELD');
    probe.mode = 'throw';
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let ready: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (ready = resolve));
    const holder = withTenant(w.db, w.tenant, async (tx) => {
      await tx.execute(sql`SELECT 1 FROM onboarding_entry_cases WHERE tenant_id = ${w.tenant} FOR UPDATE`);
      ready();
      await gate;
    });
    await held;
    await slot(w);
    expect(probe.calls).toBe(0);
    release();
    await holder;
    await slot(w);
    expect(probe.calls).toBe(1);
    expect(await state(w)).toMatchObject({ failures: 1, retryAt: expect.any(String) });
  });

  it('作业会话被终止（等同进程被杀）：新调度器实例当轮续跑，没记账的中断不算失败', async () => {
    const { w } = await dueWorld('ZZ_BE16_CLAIM_KILLED');
    probe.mode = 'hang';
    const entered = new Promise<void>((resolve) => (probe.entered = resolve));
    let open: () => void = () => undefined;
    probe.gate = new Promise<void>((resolve) => (open = resolve));
    // 被杀的会话单独用一个连接池：postgres.js 在事务中途被服务端终止的连接上 end() 会一直挂起，不能拖垮共用池
    const [{ n }] = rowsOf<{ n: string }>(await w.db.execute(sql`SELECT current_database() AS n`)) as [{ n: string }];
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.pathname = `/${n}`;
    const victim = createPgDb(url.toString(), { max: 2 });
    const first = runPreparationSlot(
      victim.db,
      () => w.clock.now,
      () => undefined,
    );
    await entered;
    await w.db.execute(sql`SELECT pg_terminate_backend(${probe.pid})`);
    open();
    await first;
    void Promise.race([victim.close(), new Promise((resolve) => setTimeout(resolve, 1000))]);
    probe.mode = 'ok';
    await slot(w);
    expect((await w.tasks()).map((row) => row.status)).toEqual(['open']);
    expect(await state(w)).toMatchObject({ failures: 0, retryAt: null });
  });
});
