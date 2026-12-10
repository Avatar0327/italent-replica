/**
 * AC-TRF-70（F-036 S6′，设计 §7.3）：AC-ORG-34「全局业务→组织锁序」迟到分支的取回与改写。
 *
 * 取回自提交 3b2bb4b 的 tests/acceptance/AC-ORG-34-concurrency-pg.test.ts：
 * 「等待组织锁时已持有需联动的旧业务头（迟到=true）」。原用例只有一笔迟到调动；
 * 改写为同周期两笔迟到（T1、T2）：T1 先经一轮调度落地，再对第二轮（T2 的第二次重建）设组织锁卡点，
 * 独立观测第二次重建同样在等组织锁之前，已锁住它要改写的旧业务头（派生的组织调整），且两笔都落地、不死锁。
 */
import { sql, withTenant, pgErrorCode } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { activationWorld } from './AC-TRF-activation-support.js';
import { tenantApi } from './support/tenant-api.js';

const database = useTestDb();

it.runIf(Boolean(process.env.TEST_DATABASE_URL))(
  'AC-TRF-70 第二次重建（T1 已落地之后）：等待组织锁时已持有派生组织调整的旧业务头，放锁后两笔都落地',
  async () => {
    const w = await activationWorld(database().db, 'trf70lock');
    const person = await w.hired();
    const t1 = await w.approve(
      await w.apply(person.employee.id, '2026-10-05', { place: 'T1' }),
      '2026-10-01T02:00:00Z',
    );
    const t2 = await w.approve(
      await w.apply(person.employee.id, '2026-10-07', { departmentId: w.to.id, place: 'T2' }),
      '2026-10-01T03:00:00Z',
    );
    const api = tenantApi(w.db, { clock: () => new Date('2026-10-01T01:00:00Z') });
    const renamed = await api.request('PATCH', `/api/tenant/org/organizations/${w.from.id}`, {
      user: w.session.user.id,
      tenant: w.session.tenant.id,
      ifMatch: w.from.revision,
      body: { name: '全局锁序改名', effectiveDate: '2026-10-09', addEmployment: true },
    });
    expect(renamed.status, await renamed.clone().text()).toBe(200);
    const adjustment = (await w.session.records(person.employee.id, '2026-10-09')).find(
      (r) => r.kind === 'org_adjustment',
    )!;
    // 第一轮（10-06）：只有 T1 到期，先落地；此时没有任何锁卡点，T2（计划 10-07）尚未到期。
    expect(await w.runScheduler('2026-10-06T01:00:00Z')).toMatchObject({ activated: [t1.id], failed: [], errors: [] });
    expect((await w.business(t2.id)).status).not.toBe('effective');
    let pending: Promise<unknown> | undefined;
    let adjustmentLocked = false;
    await withTenant(w.db, w.session.tenant.id, async (barrier) => {
      await barrier.execute(sql`SELECT tenant_id FROM org_settings WHERE tenant_id=${w.session.tenant.id} FOR UPDATE`);
      // 第二轮才设卡点：被卡住的只可能是 T2 的第二次重建。
      pending = w.runScheduler('2026-10-10T01:00:00Z');
      let waiting = false;
      for (let i = 0; i < 200 && !waiting; i++) {
        const result = await w.db.execute(sql`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%org_settings%'`);
        const rows = (Array.isArray(result) ? result : (result as { rows: { n: number }[] }).rows) as { n: number }[];
        waiting = rows[0]!.n > 0;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(waiting).toBe(true);
      try {
        await withTenant(w.db, w.session.tenant.id, async (probe) => {
          await probe.execute(sql`SELECT id FROM employment_business_objects
            WHERE tenant_id=${w.session.tenant.id} AND id=${adjustment.id}::uuid FOR UPDATE NOWAIT`);
        });
      } catch (error) {
        adjustmentLocked = pgErrorCode(error) === '55P03';
      }
    });
    expect(await pending).toMatchObject({ activated: [t2.id], failed: [], errors: [] });
    expect(adjustmentLocked).toBe(true);
    for (const target of [t1, t2])
      expect((await w.business(target.id)).activation).toMatchObject({ status: 'effective' });
    expect((await w.todos()).map((item) => item.id)).toEqual([]);
  },
);
