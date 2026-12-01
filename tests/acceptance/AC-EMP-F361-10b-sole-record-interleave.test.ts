/**
 * F-361① S2 AC-EMP-F361-10(b)（DEC-939 U7-A，设计 §1.2 / §7）：唯一记录判定必须在员工锁与业务头锁**之后**数时间轴。
 * 普通 Promise.all 不能证明这一点（时间窗太小、且旧实现也可能因“其后有记录”被别的判定挡下），所以这里用真 PG 可控交错：
 * 测试会话先持住该员工行锁，让两次删除（A 删调动、B 删入职）都停在取锁处；再放锁，A 先提交，B 才数时间轴。
 * - 锁后判（现实现）：B 看到只剩入职一条 → 409 EMPLOYMENT_SOLE_RECORD，时间轴保留入职；
 * - 把计数移到锁前（变异）：B 在 A 提交前数到两条而放行，入职也被删掉，时间轴为空 → 本用例必红。
 * 只在真 PG 跑：PGlite 是单连接，无法交错。
 */
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { recordWorld } from './AC-EMP-F361-support.js';
import { waitForBlocked, withHeldLock } from './support/pg-interleave.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();

describe.runIf(Boolean(process.env.TEST_DATABASE_URL))('AC-EMP-F361-10(b) 唯一记录：可控交错', () => {
  it('两次删除都停在员工锁上，A 先提交后 B 才数时间轴：B 恰为 409 EMPLOYMENT_SOLE_RECORD，入职记录保留', async () => {
    const { db } = database();
    const w = await recordWorld(db, 'f361-10b-interleave');
    const tenantId = w.as.tenant;
    const hireRevision = (await w.business(w.subject.hire.id)).revision;
    const toBRevision = (await w.business(w.toB.id)).revision;
    const hold = {
      run: <R>(fn: Parameters<typeof withTenant>[2]) => withTenant(db, tenantId, fn) as Promise<R>,
      take: (tx: Parameters<Parameters<typeof withTenant>[2]>[0]) =>
        tx.execute(sql`SELECT id FROM employment_employees
          WHERE tenant_id=${tenantId} AND id=${w.subject.employee.id}::uuid FOR NO KEY UPDATE`),
    };

    const { first, second } = await withHeldLock(hold, async (lock) => {
      const first = lock.track(w.removeRecord(w.toB.id, { revision: toBRevision }));
      await waitForBlocked(db, 1);
      const second = lock.track(w.removeRecord(w.subject.hire.id, { revision: hireRevision }));
      await waitForBlocked(db, 2);
      return { first, second };
    });

    const [a, b] = [await first, await second];
    expect(a.status, await a.clone().text()).toBe(200);
    expect(b.status, await b.clone().text()).toBe(409);
    expect(await b.json()).toMatchObject({
      error: { code: 'CONFLICT', details: { reason: 'EMPLOYMENT_SOLE_RECORD' } },
    });
    expect(await w.timeline()).toEqual([{ id: w.subject.hire.id, stopDate: '9999-12-31' }]);
  });
});
