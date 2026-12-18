/**
 * BE-16 16a-3b1 第 2 轮返工的真 PostgreSQL 并发回归（审查 P2-4）。PGlite 单连接无法并发，只在设了
 * TEST_DATABASE_URL 时运行（CI 的 test:pg 任务，普通角色 app_owner 也要通过）。
 * - P2-4：两个批量以相反顺序办理同两名员工的任务，各自先持有第一项的员工行锁再一起往下走；逐项独立事务提交后不应互等死锁。
 * - P2-5（调度忙锁有界等待）属定时发起，3b2 恢复时一并带回。
 */
import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import type * as PreparationWork from '../../apps/api/src/modules/onboarding/preparation-work.js';
import { json, prepWorld } from './AC-EN-BE16-06-support.js';

type WorkModule = typeof PreparationWork;
const barrier = vi.hoisted(() => ({
  expected: 0,
  arrived: 0,
  open: undefined as undefined | (() => void),
  gate: undefined as undefined | Promise<void>,
}));
vi.mock('../../apps/api/src/modules/onboarding/preparation-work.js', async (importOriginal) => {
  const original = await importOriginal<WorkModule>();
  return {
    ...original,
    completePreparation: async (...args: Parameters<WorkModule['completePreparation']>) => {
      const [tx, ctx, taskId] = args;
      if (barrier.expected > 0 && barrier.arrived < barrier.expected) {
        // 先持有本项员工行锁，再等另一个批量也持有它的第一项锁，制造“各持一把、再互相等”的交错。
        const [row] = rowsOf<{ employeeId: string }>(
          await tx.execute(sql`SELECT c.employee_id AS "employeeId" FROM onboarding_preparation_tasks t
            JOIN onboarding_entry_cases c ON c.tenant_id = t.tenant_id AND c.id = t.case_id
            WHERE t.tenant_id = ${ctx.tenantId} AND t.id = ${taskId}`),
        );
        await tx.execute(sql`SELECT 1 FROM employment_employees
          WHERE tenant_id = ${ctx.tenantId} AND id = ${row!.employeeId} FOR NO KEY UPDATE`);
        if (++barrier.arrived >= barrier.expected) barrier.open?.();
        await Promise.race([barrier.gate, new Promise((resolve) => setTimeout(resolve, 4000))]);
      }
      return original.completePreparation(...args);
    },
  };
});

const testDb = useTestDb();
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const ZZ = 'ZZ_BE16_R2PG_';

run('BE-16 16a-3b 第 2 轮：真 PostgreSQL 并发', () => {
  it('AC-EN-06 P2-4 两个批量相反顺序办理同两名员工：无死锁，各项独立落地', async () => {
    const w = await prepWorld(testDb().db, 'ZZ_BE16_R2PG_ORDER');
    const a = await w.member(ZZ + 'OA');
    await w.configure([{ kind: 'member', id: a.id }]);
    await w.pending(ZZ + 'ORDER1', '2026-10-08');
    await w.pending(ZZ + 'ORDER2', '2026-10-08');
    w.clock.now = new Date('2026-10-05T12:00:00Z');
    await w.poll();
    type Todo = { id: string; revision: number; businessId: string; businessRevision: number };
    const todos = (await json<{ items: Todo[] }>(await a.request('GET', '/my/preparations'))).items;
    expect(todos).toHaveLength(2);
    const send = (order: Todo[]) =>
      a.request('POST', '/my/preparations/complete-batch', {
        ifMatch: 0,
        idempotencyKey: randomUUID(),
        body: {
          targets: order.map(({ id, revision, businessId, businessRevision }) => ({
            id,
            revision,
            businessId,
            businessRevision,
          })),
          values: { remark: 'ZZ_BE16_PG' },
        },
      });
    barrier.arrived = 0;
    barrier.expected = 2;
    barrier.gate = new Promise<void>((resolve) => (barrier.open = resolve));
    const [first, second] = await Promise.all([send(todos), send([...todos].reverse())]);
    barrier.expected = 0;
    expect([first.status, second.status], await first.clone().text()).toEqual([202, 202]);
    expect((await w.tasks()).map((row) => row.status)).toEqual(['completed', 'completed']);
  });
  // 第 3 轮：改期事务同时持员工锁和阶段行锁时，记退避的 UPDATE 也不能无上限等锁
  // 3b2 第 2 轮 P2-2：没抢到作业（员工锁或阶段行被占）一律不执行、不记账，不算失败也不退避；候选不丢，释放后下一轮即发起
  it.each([
    ['员工行锁', false, 0, 2],
    ['员工行锁和阶段行锁（改期事务）', true, 0, 2],
  ])(
    'AC-EN-02 P2-5 某候选的%s被长期持有：调度不整轮阻塞，其余候选照常发起',
    async (_name, withStage, failures, total) => {
      const w = await prepWorld(testDb().db, 'ZZ_BE16_R2PG_BUSY' + (withStage ? 'S' : ''));
      const a = await w.member(ZZ + 'BA');
      await w.configure([{ kind: 'member', id: a.id }]);
      await w.pending(ZZ + 'BUSY1', '2026-10-08');
      await w.pending(ZZ + 'BUSY2', '2026-10-08');
      const cases = await withTenant(w.db, w.tenant, async (tx) =>
        rowsOf<{ id: string; employeeId: string }>(
          await tx.execute(sql`SELECT id, employee_id AS "employeeId" FROM onboarding_entry_cases
          WHERE tenant_id = ${w.tenant} ORDER BY id`),
        ),
      );
      // 同一轮里排在准备步骤之前的采集创建作业（另一切片）等员工锁没有上限；先收掉它，隔离出准备步骤本身的有界等锁。
      await withTenant(w.db, w.tenant, (tx) =>
        tx.execute(sql`UPDATE onboarding_collection_jobs SET status = 'done' WHERE tenant_id = ${w.tenant}`),
      );
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const lockedReady = new Promise<void>((resolve) => (locked = resolve));
      const holder = withTenant(w.db, w.tenant, async (tx) => {
        await tx.execute(sql`SELECT 1 FROM employment_employees
        WHERE tenant_id = ${w.tenant} AND id = ${cases[0]!.employeeId} FOR NO KEY UPDATE`);
        if (withStage)
          await tx.execute(sql`SELECT 1 FROM onboarding_entry_cases
          WHERE tenant_id = ${w.tenant} AND id = ${cases[0]!.id} FOR UPDATE`);
        locked();
        await held;
      });
      await lockedReady;
      w.clock.now = new Date('2026-10-05T12:00:00Z');
      const polling = w.poll();
      await Promise.race([polling, new Promise((resolve) => setTimeout(resolve, 8000))]);
      const launched = (await w.tasks()).length;
      release();
      await holder;
      await polling;
      expect(launched).toBe(1);
      await w.poll();
      const [busy] = await withTenant(w.db, w.tenant, async (tx) =>
        rowsOf<{ failures: number }>(
          await tx.execute(sql`SELECT prep_failures AS failures FROM onboarding_entry_cases
          WHERE tenant_id = ${w.tenant} AND id = ${cases[0]!.id}`),
        ),
      );
      expect(busy!.failures).toBe(failures);
      expect((await w.tasks()).length).toBe(total);
    },
  );
});
