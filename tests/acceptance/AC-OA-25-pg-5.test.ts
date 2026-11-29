/**
 * AC-OA-25-pg ⑤（R2-T08 §9.1 锁序、§6.4 离职不挂暂停）：调整单执行（调动行）vs 同员工离职生效。
 * 两者取同一把员工行锁。定时执行器不排队等 HR 事务（BE-16 16a-7 修补 r2）：持锁会话占住该员工行期间，
 * 执行遇忙就结束本次尝试——不阻塞、没有结果、不记失败；离职请求排在锁后，放锁后拿到锁成功。
 * 之后下一刻再跑执行，调动基线（员工 revision）已变，记 BASELINE_CHANGED。没有死锁，恰一方成功。
 * 另有不持锁的“执行先”确定用例：执行成功后离职因员工 revision 已变 409（REVISION_CONFLICT）。
 * PGlite 单连接无法并发，只在设了 TEST_DATABASE_URL 时运行。
 */
import { sql, withTenant, type Tx } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { transferWorld } from './AC-OA-11cb-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { waitForBlocked, withHeldLock, type HeldLockSpec } from './support/pg-interleave.js';

const testDb = useTestDb();

describe.runIf(Boolean(process.env.TEST_DATABASE_URL))('AC-OA-25-pg ⑤ 执行（调动行）vs 同员工离职生效', () => {
  async function setup(name: string) {
    const w = await transferWorld(testDb().db, name);
    const mover = await w.staff(w.a);
    const adjustment = await w.approvedWithTransfers([w.a, w.b], [[mover]]);
    const revision = await w.inTenant(async (tx) =>
      Number(
        resultRows<{ revision: number }>(
          await tx.execute(sql`SELECT revision FROM employment_employees WHERE id = ${mover}`),
        )[0]!.revision,
      ),
    );
    const leave = () =>
      w.call('POST', `/api/tenant/employment/employees/${mover}/businesses`, {
        ifMatch: revision,
        body: { kind: 'leave', mode: 'direct', effectiveDate: '2026-11-01', lastWorkDate: '2026-10-31' },
      });
    return { w, mover, adjustment, leave };
  }

  it.each(['执行先', '离职先'] as const)(
    '员工行锁被占（%s）：执行遇忙不等锁，离职成功，下一刻执行记基线已变',
    async (order) => {
      const { w, mover, adjustment, leave } = await setup(`oa25-5-${order}`);
      // 同一进程的两次执行共用持有者令牌：遇忙不释放租约（与 retry 一致），下一刻由同一进程续跑
      const holderToken = `p-oa25-5-${order}`;
      const run = () => w.run({ holderToken });
      const settings: HeldLockSpec = {
        run: (fn) => withTenant(testDb().db, w.tenant.id, fn),
        take: (tx: Tx) =>
          tx.execute(sql`SELECT id FROM employment_employees WHERE tenant_id = ${w.tenant.id} AND id = ${mover}::uuid
          FOR NO KEY UPDATE`),
      };
      // 执行器在持锁期间整轮跑完（遇忙即返回）；离职请求排在锁后。执行先 / 离职先只是两者发起的先后。
      const { leaveRequest } = await withHeldLock(settings, async (lock) => {
        if (order === '执行先') await lock.track(run());
        const request = lock.track(leave());
        await waitForBlocked(testDb().db, 1);
        if (order === '离职先') await lock.track(run());
        return { leaveRequest: request }; // 包一层：直接返回 promise 会在放锁前被 await 住
      });
      const response = await leaveRequest;
      const text = await response.text();
      expect(response.status, `离职应在放锁后成功：${text}`).toBe(201);
      expect(text).not.toContain('CONCURRENT_CONFLICT');
      // 遇忙不是业务失败：明细行没有结果，也没有失败记录
      const [busyRow] = await w.transferRows(adjustment.id);
      expect(busyRow).toMatchObject({ execution_result: null, execution_reason: null });
      expect(await w.failures(adjustment.id)).toEqual([]);

      // 下一刻再跑：员工 revision 已被离职推进，调动基线失败是具体业务拒绝
      await run();
      const [row] = await w.transferRows(adjustment.id);
      expect(row).toMatchObject({ execution_result: 2, execution_reason: 'BASELINE_CHANGED' });
    },
  );

  it('不持锁：执行先完成，随后的离职因员工 revision 已变 409（REVISION_CONFLICT）', async () => {
    const { w, adjustment, leave } = await setup('oa25-5-sequential');
    await w.run();
    const [row] = await w.transferRows(adjustment.id);
    expect(row).toMatchObject({ execution_result: 1 });
    const response = await leave();
    const text = await response.text();
    expect(response.status, `离职应因员工 revision 已变 409：${text}`).toBe(409);
    // 必须是“员工 revision 已变”这一具体拒绝，别的 409（幂等冲突、业务冲突等）不能算数
    expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe('REVISION_CONFLICT');
  });
});
