/**
 * BE-16 16a-3b1 第 2 轮返工的真 PostgreSQL 并发回归（审查 P2-4）。PGlite 单连接无法并发，只在设了
 * TEST_DATABASE_URL 时运行（CI 的 test:pg 任务，普通角色 app_owner 也要通过）。
 * - P2-4：两个批量以相反顺序办理同两名员工的任务，各自先持有第一项的员工行锁再一起往下走；逐项独立事务提交后不应互等死锁。
 * - P2-5（调度忙锁有界等待）属定时发起，3b2 恢复时一并带回。
 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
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
  // P2-5（调度忙锁不整轮阻塞、退避补记）随定时发起剪出本片，归 3b2 恢复。
});
