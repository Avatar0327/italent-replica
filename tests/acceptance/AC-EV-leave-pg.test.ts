/** C2-1b 真 PG：员工锁交错、旧离职迟消费、迁移锁表防止入队窗口丢失。 */
import { sql, withTenant } from '@italent/db';
import { withCurrentWriteColumns, createTestDb, useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { lockEmploymentEmployee } from '../../apps/api/src/modules/employment/record-store.js';
import { assertCycleActive } from '../../apps/api/src/modules/evaluation/cycle-guard.js';
import { evaluationLeaveProbe, runEvaluationLeave } from '../../apps/api/src/modules/evaluation/leave-handler.js';
import {
  evaluationLeaveWorld,
  lockEvaluation,
  signal,
  waitForLock,
  LEAVE_MIGRATION,
  replayLeaveMigration,
  rowsOf,
} from './AC-EV-leave-support.js';
import { addPreAssessmentTable } from './support/pre-assessment-schema.js';
import { addPreBlacklistTable } from './support/pre-blacklist-schema.js';
import { addPreInternCycleColumn } from './support/pre-intern-cycle-schema.js';
import { addPrePartTimeTables } from './support/pre-part-time-schema.js';

const database = useTestDb();
describe.skipIf(!process.env.TEST_DATABASE_URL)('AC-EV-leave-pg：设计 §7.4 ③⑥⑩', () => {
  it('离职处理器先持员工锁，评定写入真实等待，放行后 409，已终止评定不被写入', async () => {
    const w = await evaluationLeaveWorld(database().db);
    const id = await w.seed();
    await w.leave();
    const held = signal();
    const release = signal();
    evaluationLeaveProbe.afterRecheck = async () => {
      held.resolve();
      await release.promise;
    };
    let worker: Promise<unknown> | undefined;
    let writer: Promise<unknown> | undefined;
    try {
      worker = runEvaluationLeave(w.db, w.tenantId, { clock: () => w.ctx().now });
      await held.promise;
      let finished = false;
      writer = withTenant(w.db, w.tenantId, async (tx) => {
        await lockEmploymentEmployee(tx, w.ctx(), w.f.mgrA.id);
        await lockEvaluation(tx, w.tenantId, id);
        await assertCycleActive(tx, w.ctx(), await w.cycle());
        await tx.execute(sql`UPDATE ev_staff_evaluations SET final_score=99
          WHERE tenant_id=${w.tenantId} AND id=${id}::uuid`);
      })
        .then(
          () => ({ status: 200 }),
          (error: unknown) => error,
        )
        .finally(() => {
          finished = true;
        });
      await waitForLock(w.db, () => finished);
      release.resolve();
      await worker;
      expect(await writer).toMatchObject({ status: 409, details: { reason: 'EMPLOYEE_LEFT' } });
      expect(await w.read(id)).toMatchObject({ terminated_reason: 'leave', final_score: null });
    } finally {
      release.resolve();
      await Promise.allSettled([worker, writer]);
      evaluationLeaveProbe.afterRecheck = undefined;
    }
  });

  it('评定写入先持员工锁，离职登记等待；写入提交后离职落地并终止，没有丢失更新', async () => {
    const w = await evaluationLeaveWorld(database().db);
    const id = await w.seed();
    const cycleId = await w.cycle();
    const held = signal();
    const release = signal();
    const writer = withTenant(w.db, w.tenantId, async (tx) => {
      await lockEmploymentEmployee(tx, w.ctx(), w.f.mgrA.id);
      await lockEvaluation(tx, w.tenantId, id);
      await assertCycleActive(tx, w.ctx(), cycleId);
      held.resolve();
      await release.promise;
      await tx.execute(sql`UPDATE ev_staff_evaluations SET final_score=88, revision=revision+1
        WHERE tenant_id=${w.tenantId} AND id=${id}::uuid`);
    });
    let leaving: ReturnType<typeof w.leave> | undefined;
    try {
      await held.promise;
      let finished = false;
      leaving = w.leave().finally(() => {
        finished = true;
      });
      await waitForLock(w.db, () => finished);
      release.resolve();
      await writer;
      await leaving;
      expect(await runEvaluationLeave(w.db, w.tenantId, { clock: () => w.ctx().now })).toMatchObject({ done: 1 });
      expect(await w.read(id)).toMatchObject({ terminated_reason: 'leave', final_score: '88.00', revision: 3 });
    } finally {
      release.resolve();
      await Promise.allSettled([writer, leaving]);
    }
  });

  it.each(['writer_first', 'migration_first'] as const)(
    '迁移与未提交离职事件交错 %s：未来离职补入与新事件都不丢、各只有一行',
    async (order) => {
      const handle = await createTestDb({ migrateBefore: LEAVE_MIGRATION });
      const held = signal();
      const release = signal();
      let first: Promise<unknown> | undefined;
      let second: Promise<unknown> | undefined;
      try {
        // R2 BE-8a：前置步骤里的入职会查黑名单表，旧结构上临时补出，升级迁移前撤掉（support/pre-blacklist-schema.ts）
        const restoreBlacklist = await addPreBlacklistTable(handle.db);
        // R2 BE-7 PT-2：旧结构上的任职写入在提交前复核会查兼职表，临时补出；writer_first 在升级迁移前撤掉，
        // migration_first 全程不跑完整迁移，随测试库销毁（support/pre-part-time-schema.ts）
        const restorePartTime = await addPrePartTimeTables(handle.db);
        // R2-T03 B3-3：离职开闸后旧结构上的离职会查在途考核，临时补出考核表（同下，support/pre-assessment-schema.ts）
        const restoreAssessment = await addPreAssessmentTable(handle.db);
        // F-480：任职写入会读写 employment_cycles.trainee_start_date，旧结构没有，临时补列；writer_first 在升级迁移前撤掉，
        // migration_first 全程不跑完整迁移，随测试库销毁（同兼职表，support/pre-intern-cycle-schema.ts）
        const restoreInternCycle = await addPreInternCycleColumn(handle.db);
        const w = await withCurrentWriteColumns(handle.db, () => evaluationLeaveWorld(handle.db));
        await restoreBlacklist();
        // 补入语句按数据库当天筛生效日（0124：start_date >= CURRENT_DATE-1），离职日必须相对当天取，写死会到期变红。
        const [date] = rowsOf<{ future: string }>(
          await handle.db.execute(sql`SELECT (CURRENT_DATE+7)::text AS future`),
        );
        const future = date!.future;
        const { leave, other } = await withCurrentWriteColumns(handle.db, async () => {
          const leave = await w.leave(future);
          const other = order === 'writer_first' ? await w.leave(future, w.f.mgrB.id) : null;
          return { leave, other };
        });
        if (order === 'writer_first') {
          await restorePartTime();
          await restoreAssessment();
          await restoreInternCycle();
        }
        // migration_first 仍用当前接口写旧结构；writer_first 必须先撤列再跑完整迁移。
        const interleave = async () => {
          try {
            let otherId = other?.id;
            const insert = async (pause: boolean) =>
              withTenant(w.db, w.tenantId, async (tx) => {
                await tx.execute(sql`INSERT INTO employment_outbox
          (tenant_id, employee_id, business_id, object_type, object_id, event_type, payload,
            state, command_id, payload_version_id, created_at)
          SELECT tenant_id, employee_id, business_id, object_type, object_id, event_type, payload,
            state, 'interleave-' || gen_random_uuid()::text, payload_version_id, created_at
          FROM employment_outbox WHERE tenant_id=${w.tenantId} AND object_id=${other!.id}::uuid
            AND event_type='employment.record.create' LIMIT 1`);
                if (pause) {
                  held.resolve();
                  await release.promise;
                }
              });
            if (order === 'writer_first') first = insert(true);
            else
              first = handle.db.transaction(async (tx) => {
                await tx.execute(sql`LOCK TABLE employment_outbox IN SHARE ROW EXCLUSIVE MODE`);
                await replayLeaveMigration(tx);
                held.resolve();
                await release.promise;
              });
            await held.promise;
            let finished = false;
            second = (
              order === 'writer_first'
                ? handle.migrate()
                : w.leave(future, w.f.mgrB.id).then((saved) => {
                    otherId = saved.id;
                  })
            ).finally(() => {
              finished = true;
            });
            await waitForLock(w.db, () => finished);
            release.resolve();
            await Promise.all([first, second]);
            expect(otherId).toBeTruthy();
            expect(await w.queue(leave.id)).toHaveLength(1);
            expect(await w.queue(otherId!)).toHaveLength(1);
            await replayLeaveMigration(handle.db);
            expect(await w.queue(leave.id)).toHaveLength(1);
            expect(await w.queue(otherId!)).toHaveLength(1);
          } finally {
            // 先结束可能持锁的事务，再让通用夹具撤列；异常路径也不能让 DDL 等待自身未释放的锁。
            release.resolve();
            await Promise.allSettled([first, second]);
          }
        };
        if (order === 'migration_first') await withCurrentWriteColumns(handle.db, interleave);
        else await interleave();
      } finally {
        release.resolve();
        await Promise.allSettled([first, second]);
        await handle.close();
      }
    },
  );
});
