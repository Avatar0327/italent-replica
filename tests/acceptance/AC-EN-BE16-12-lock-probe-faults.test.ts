/**
 * BE-16 16a-7 修补 r3（review_r2 P2-3）：锁探针自身的清理路径。
 * 持锁事务之后无论是观察者连不上、诊断查询挂住，还是超时钩子触发，员工行锁都必须释放，
 * 否则调度器与测试库收不了尾（外层 vitest 超时后遗留持锁会话）。真 PG 故障注入。
 */
import { sql, withTenant, type Db } from '@italent/db';
import { describe, expect, it, vi } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { transferWorld } from './AC-OA-11cb-support.js';
import {
  holdEmployee,
  realPostgres,
  releaseOnFailure,
  roundWhileEmployeeHeld,
  withDedicatedDb,
  type Observer,
} from './support/scheduler-lock-probe.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** 另开事务探这把行锁：SKIP LOCKED 取得到 = 持锁事务已经释放。 */
async function lockIsFree(db: Db, tenantId: string, employeeId: string) {
  return withTenant(db, tenantId, async (tx) => {
    const rows = rowsOf<{ id: string }>(
      await tx.execute(sql`SELECT id FROM employment_employees
        WHERE tenant_id = ${tenantId} AND id = ${employeeId}::uuid FOR NO KEY UPDATE SKIP LOCKED`),
    );
    return rows.length === 1;
  });
}

/** 安全网：用例自己出错时不留持锁会话，否则测试库删不掉。 */
async function terminateIdleHolders(db: Db) {
  await db.execute(sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = current_database() AND state = 'idle in transaction' AND pid <> pg_backend_pid()`);
}

describe.skipIf(!realPostgres)('AC-EN-BE16-12 锁探针故障注入（真 PG）', () => {
  it('观察者连接失败：错误照常抛出，持锁事务已释放', async () => {
    await withDedicatedDb(async (db) => {
      const w = await transferWorld(db, 'probe-observer-fail');
      const employeeId = await w.staff(w.a);
      try {
        await expect(
          roundWhileEmployeeHeld({ db, tenantId: w.tenant.id, employeeId, clock: w.clock }, async () => undefined, {
            openObserver: async () => {
              throw new Error('观察者连接失败');
            },
          }),
        ).rejects.toThrow('观察者连接失败');
        expect(await lockIsFree(db, w.tenant.id, employeeId)).toBe(true);
      } finally {
        await terminateIdleHolders(db);
      }
    });
  });

  it('超时 / 失败钩子：诊断查询挂住也先放锁，且收尾有上限', async () => {
    await withDedicatedDb(async (db) => {
      const w = await transferWorld(db, 'probe-diagnostic-hang');
      const employeeId = await w.staff(w.a);
      const held = await holdEmployee(db, w.tenant.id, employeeId);
      try {
        const diagnostic = { freeAtStart: undefined as boolean | undefined, closed: false };
        const hanging = {
          waitingOn: async () => [],
          sessions: async () => {
            diagnostic.freeAtStart = await lockIsFree(db, w.tenant.id, employeeId);
            return new Promise<never>(() => undefined);
          },
          close: async () => {
            diagnostic.closed = true;
          },
        } as unknown as Observer;
        const started = Date.now();
        await releaseOnFailure(held, hanging, [], 200);
        expect(Date.now() - started, '诊断挂住时收尾仍有上限').toBeLessThan(5_000);
        expect(diagnostic.freeAtStart, '诊断开始时锁已经放了').toBe(true);
        expect(await lockIsFree(db, w.tenant.id, employeeId)).toBe(true);
        await held.done;
      } finally {
        held.release();
        await terminateIdleHolders(db);
      }
    });
  });

  it('超时 / 失败钩子：观察者从未连通（undefined）也放锁', async () => {
    await withDedicatedDb(async (db) => {
      const w = await transferWorld(db, 'probe-no-observer');
      const employeeId = await w.staff(w.a);
      const held = await holdEmployee(db, w.tenant.id, employeeId);
      try {
        await releaseOnFailure(held, undefined, [], 200);
        expect(await lockIsFree(db, w.tenant.id, employeeId)).toBe(true);
      } finally {
        held.release();
        await terminateIdleHolders(db);
      }
    });
  });
});
