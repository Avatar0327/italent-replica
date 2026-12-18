import { setTimeout as delay } from 'node:timers/promises';
import { createPgDb, sql, withTenant, type Tx } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import type * as PreparationNotify from '../../apps/api/src/modules/onboarding/preparation-notify.js';
import { runPreparationSlot } from '../../apps/api/src/modules/onboarding/preparation-remind.js';
import { prepWorld, type PrepWorld } from './AC-EN-BE16-06-support.js';

const faults = vi.hoisted(() => new Map<string, (tx: Tx) => Promise<unknown>>());
vi.mock('../../apps/api/src/modules/onboarding/preparation-notify.js', async (importOriginal) => {
  const original = await importOriginal<typeof PreparationNotify>();
  return {
    ...original,
    notifyOpenAssignees: async (...args: Parameters<typeof original.notifyOpenAssignees>) => {
      await original.notifyOpenAssignees(...args);
      await faults.get(args[1].tenantId)?.(args[0]);
    },
  };
});

const testDb = useTestDb();

async function dueWorld(label: string) {
  const w = await prepWorld(testDb().db, label);
  const assignee = await w.member(label + '_A');
  await w.configure([{ kind: 'member', id: assignee.id }]);
  await w.pending(label, '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  return w;
}

const state = (w: PrepWorld) =>
  withTenant(w.db, w.tenant, async (tx) => {
    const [row] = rowsOf(
      await tx.execute(sql`SELECT prep_launch_attempt AS attempt, prep_failures AS failures,
        extract(epoch FROM prep_checked_at)::float8 AS checked, extract(epoch FROM prep_retry_at)::float8 AS retry
        FROM onboarding_entry_cases
        WHERE tenant_id = ${w.tenant}`),
    );
    return row;
  });
const audits = (w: PrepWorld) =>
  withTenant(w.db, w.tenant, async (tx) =>
    rowsOf(
      await tx.execute(sql`SELECT action FROM audit_events WHERE tenant_id = ${w.tenant}
        AND object_type = 'onboarding-preparation-task'`),
    ),
  );

describe('AC-EN-BE16-06 / F-618 准备作业事务中断与记账', () => {
  // PGlite 没有可由另一会话终止的后端进程。
  it.skipIf(!process.env.TEST_DATABASE_URL)(
    '会话终止后进程无未捕获异常，回滚后下一轮只发起一次',
    async () => {
      const w = await dueWorld('ZZ_F618_KILLED');
      const [database] = rowsOf<{ name: string }>(await w.db.execute(sql`SELECT current_database() AS name`));
      const url = new URL(process.env.TEST_DATABASE_URL!);
      url.pathname = `/${database!.name}`;
      const victim = createPgDb(url.toString(), { max: 1 });
      const uncaught: string[] = [];
      const observe = (error: Error) => void uncaught.push(error.message);
      const errors: unknown[] = [];
      const victimTransaction = victim.db.transaction.bind(victim.db);
      // 后续扫描用独立正常连接，避免重连同一驱动槽掩盖原事务对空 socket 的写入。
      vi.spyOn(victim.db, 'transaction').mockImplementation((fn, config) =>
        errors.length ? w.db.transaction(fn, config) : victimTransaction(fn, config),
      );
      let entered: (pid: number) => void;
      const backendPid = new Promise<number>((resolve) => (entered = resolve));
      // 写入任务、受托人、审计和待办通知之后，再使保存点内的真实 SQL 因断连失败。
      faults.set(w.tenant, async (tx) => {
        const [backend] = rowsOf<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`));
        entered(backend!.pid);
        await tx.execute(sql`SELECT pg_sleep(60)`);
      });
      process.on('uncaughtException', observe);
      const interrupted = runPreparationSlot(
        victim.db,
        () => w.clock.now,
        (error) => errors.push(error),
      );
      try {
        const pid = await Promise.race([
          backendPid,
          interrupted.then(() => {
            throw new Error('准备作业结束前未进入保存点中的故障注入');
          }),
        ]);
        await vi.waitFor(
          async () =>
            expect(rowsOf(await w.db.execute(sql`SELECT wait_event FROM pg_stat_activity WHERE pid = ${pid}`))).toEqual(
              [{ wait_event: 'PgSleep' }],
            ),
          { timeout: 10_000 },
        );
        expect(rowsOf(await w.db.execute(sql`SELECT pg_terminate_backend(${pid}, 10000) AS terminated`))).toEqual([
          { terminated: true },
        ]);
        await expect(interrupted, '终止作业会话后本轮调度仍能结束').resolves.toBeUndefined();
        // postgres.js 的孤儿事务可能在随后一个 setImmediate 内向空 socket 写入。
        await delay(200);
        expect(uncaught, '终止会话不得留下进程级未捕获异常').toEqual([]);
        expect(errors).toEqual([expect.objectContaining({ code: 'CONNECTION_CLOSED' })]);
        expect(await state(w)).toEqual({ attempt: 0, failures: 0, checked: null, retry: null });
        expect(await w.tasks()).toEqual([]);
        expect(await w.notices()).toEqual([]);
        expect(await audits(w)).toEqual([]);
      } finally {
        process.off('uncaughtException', observe);
        faults.delete(w.tenant);
        // 基线驱动的孤儿事务可能使关闭被杀的池挂起，隔离在本用例内。
        await Promise.race([victim.close(), delay(1000)]);
      }

      await w.poll();
      expect(await state(w)).toEqual({ attempt: 1, failures: 0, checked: w.clock.now.getTime() / 1000, retry: null });
      expect(await w.tasks()).toMatchObject([{ status: 'open' }]);
      expect(await w.notices()).toMatchObject([{ kind: 'todo', status: 'pending' }]);
      expect(await audits(w)).toEqual([{ action: 'onboarding.preparation.open' }]);
    },
    120_000,
  );

  it('连接仍有效的 57014 失败回滚保存点并照常记录退避', async () => {
    const w = await dueWorld('ZZ_F618_CANCELLED_QUERY');
    faults.set(w.tenant, (tx) =>
      tx.execute(
        sql`DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '57014', MESSAGE = 'test statement cancelled'; END $$`,
      ),
    );
    const errors: unknown[] = [];
    try {
      await runPreparationSlot(
        w.db,
        () => w.clock.now,
        (error) => errors.push(error),
      );
    } finally {
      faults.delete(w.tenant);
    }
    expect(errors.map(String)).toEqual([expect.stringContaining('事务未确认')]);
    expect(await state(w)).toEqual({
      attempt: 1,
      failures: 1,
      checked: w.clock.now.getTime() / 1000,
      retry: Date.parse('2026-10-05T12:02:00Z') / 1000,
    });
    expect(await w.tasks()).toEqual([]);
    expect(await w.notices()).toEqual([]);
    expect(await audits(w)).toEqual([]);
  });
});
