/**
 * BE-16 16a-3b2 F-596：采集建槽定时作业的跨进程互斥（真 PG，普通角色 app_owner 也要通过）。
 * - 另一实例的事务正持有同租户同阶段的建槽建议锁：本实例原样跳过，作业状态与尝试次数都不动，不排队等锁；
 * - 释放后的下一轮正常处理一次；
 * - 两个调度器实例并发跑同一轮：作业只被消费一次，不报错。
 */
import { asc, eq, onboardingCollectionJobs, onboardingEntryCases, sql, withTenant, type Db } from '@italent/db';
import { describe, expect, it, vi } from 'vitest';
import { asUuid, advisoryLock } from '../../apps/api/src/advisory-lock.js';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { addPending, entryWorld } from './AC-EN-BE2a-support.js';
import { realPostgres, withDedicatedDb } from './support/scheduler-lock-probe.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

async function round(db: Db, at: string) {
  const errors: unknown[] = [];
  await startEmploymentActivationScheduler(db, { clock: () => new Date(at), onError: (e) => errors.push(e) }).stop();
  return errors;
}

/** 另一个“实例”：开事务取同一把建槽建议锁，直到 release 才结束。 */
async function holdCreationLock(db: Db, tenantId: string, caseId: string) {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let ready: () => void = () => undefined;
  const started = new Promise<void>((resolve) => (ready = resolve));
  const done = withTenant(db, tenantId, async (tx) => {
    await advisoryLock(tx, 'be16:collection-creation:', asUuid(tenantId), ':', asUuid(caseId));
    ready();
    await gate;
  });
  await Promise.race([started, done.then(() => Promise.reject(new Error('持锁事务提前结束')))]);
  return { release, done };
}

describe.skipIf(!realPostgres)('AC-EN-BE16-06 F-596 采集建槽跨进程互斥（真 PG）', () => {
  async function setup(db: Db, label: string) {
    const w = await entryWorld(db, label);
    const tenantId = w.session.tenant.id;
    const entry = await addPending(w, '2026-10-20', `${label}_E`);
    const [stage] = await withTenant(db, tenantId, (tx) =>
      tx.select().from(onboardingEntryCases).where(eq(onboardingEntryCases.employeeId, entry.employee.id)),
    );
    const job = async () => {
      const [row] = await withTenant(db, tenantId, (tx) =>
        tx.select().from(onboardingCollectionJobs).where(eq(onboardingCollectionJobs.caseId, stage!.id)),
      );
      return row!;
    };
    return { tenantId, caseId: stage!.id, job };
  }

  it('别的实例持有建槽建议锁：跳过且不动作业状态与尝试次数，不等待；释放后下一轮处理一次', async () => {
    await withDedicatedDb(async (db) => {
      const { tenantId, caseId, job } = await setup(db, 'ZZ_BE16_F596_HELD');
      expect(await job()).toMatchObject({ status: 'pending', attempts: 0 });
      const held = await holdCreationLock(db, tenantId, caseId);
      let errors: unknown[];
      try {
        // 持锁期间整轮必须能结束（不排队等锁）
        errors = await round(db, '2026-10-03T12:00:00Z');
        expect(await job()).toMatchObject({ status: 'pending', attempts: 0 });
      } finally {
        held.release();
        await held.done;
      }
      expect(errors).toEqual([]);
      expect(await round(db, '2026-10-03T13:00:00Z')).toEqual([]);
      expect(await job()).toMatchObject({ attempts: 1 });
      expect((await job()).status).not.toBe('pending');
    });
  });

  // 3b2 第 3 轮 DEC-385 ①：固定取前 100 条、跳过不推进，窗口外的作业在员工锁持续被占期间一直排不上
  it('101 个作业且前 100 个员工锁持续被占：持锁期间窗口外作业已建槽，被占的不记账', async () => {
    await withDedicatedDb(async (db) => {
      const w = await entryWorld(db, 'ZZ_BE16_WIN');
      const tenantId = w.session.tenant.id;
      for (let i = 0; i < 101; i++) await addPending(w, '2026-10-20', `ZZ_BE16_WIN_${i}`);
      const jobs = await withTenant(db, tenantId, (tx) =>
        tx
          .select({ id: onboardingCollectionJobs.caseId, employeeId: onboardingEntryCases.employeeId })
          .from(onboardingCollectionJobs)
          .innerJoin(onboardingEntryCases, eq(onboardingEntryCases.id, onboardingCollectionJobs.caseId))
          .orderBy(asc(onboardingCollectionJobs.nextAttemptAt), asc(onboardingCollectionJobs.caseId)),
      );
      const busy = jobs.slice(0, 100).map((job) => `'${job.employeeId}'::uuid`);
      let release: () => void = () => undefined;
      let locked: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const ready = new Promise<void>((resolve) => (locked = resolve));
      const holder = withTenant(db, tenantId, async (tx) => {
        await tx.execute(
          sql.raw(`SELECT 1 FROM employment_employees WHERE id IN (${busy.join(',')}) FOR NO KEY UPDATE`),
        );
        locked();
        await gate;
      });
      try {
        // 就绪信号：FOR NO KEY UPDATE 已成功才开始轮询；持锁事务自己出错时让 holder 的错误先暴露。
        await Promise.race([ready, holder]);
        expect(await round(db, '2026-10-03T12:00:00Z')).toEqual([]);
        const rows = await withTenant(db, tenantId, (tx) => tx.select().from(onboardingCollectionJobs));
        const target = rows.find((row) => row.caseId === jobs[100]!.id)!;
        expect(target.attempts, '窗口外作业应在员工锁仍被占时已被处理').toBe(1);
        expect(rows.filter((row) => row.attempts > 0)).toHaveLength(1);
      } finally {
        release();
        await holder;
      }
    });
  });

  it('两个调度器实例并发跑同一轮：作业只消费一次，不报错', async () => {
    await withDedicatedDb(async (db) => {
      const { job } = await setup(db, 'ZZ_BE16_F596_TWO');
      const results = await Promise.all([round(db, '2026-10-03T12:00:00Z'), round(db, '2026-10-03T12:00:00Z')]);
      expect(results).toEqual([[], []]);
      expect(await job()).toMatchObject({ attempts: 1 });
    });
  });
});
