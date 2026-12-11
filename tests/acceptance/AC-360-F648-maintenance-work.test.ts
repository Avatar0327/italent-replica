import { randomUUID } from 'node:crypto';
import { sql, withPlatform, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { world360 } from './AC-360-support.js';
import { hire } from './support/f648-confirmer-scene.js';
import { assertModelPoints, type Point } from './support/f648-pressure.js';

const database = useTestDb();

it.skipIf(testDbMode() !== 'pg')('AC-360-F648：空租户开通不等待关系源表，上线即有完整读路径', async () => {
  const { db } = database();
  const tenant = randomUUID();
  const absentEmployee = randomUUID();
  let announce!: () => void;
  let release!: () => void;
  const locked = new Promise<void>((resolve) => {
    announce = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE org_versions, employment_timeline IN ACCESS EXCLUSIVE MODE`);
    announce();
    await released;
  });

  try {
    await Promise.race([locked, holder]);
    await withPlatform(db, async (tx) => {
      // 超时只限制锁等待。机器变慢时，开通本身的计算时间不会误判。
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`INSERT INTO tenants(id, code, name) VALUES (${tenant}, ${tenant}, '合成租户')`);
    });
    const counts = await withTenant(db, tenant, (tx) =>
      tx.execute(
        sql`SELECT public.f648_relation_counts(${tenant}::uuid, ${absentEmployee}::uuid, '2026-10-01') AS value`,
      ),
    );
    expect([...(counts as unknown as unknown[])]).toEqual([{ value: { organizations: 0, reports: 0 } }]);

    const [result] = (await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenant}, true)`);
      return tx.execute(sql`
        SELECT f648_relation.read_counts(${tenant}::uuid, ${absentEmployee}::uuid, '2026-10-01', true)->'trace' AS trace
      `);
    })) as unknown as { trace: Point[] }[];
    assertModelPoints(result!.trace, tenant);
  } finally {
    release();
    await holder;
  }
});

it('AC-360-F648：直属计数差量抵消时仍更新下一次发布所需的前镜像', async () => {
  const { db } = database();
  const world = await world360(db, 'f648-maintenance');
  const tenant = world.tenantId;
  const org = await world.session.org('任职组织', { establishedOn: '2025-01-01' });
  const first = await hire(world, '第一负责人', org.id);
  const second = await hire(world, '第二负责人', org.id);
  const a = await hire(world, '甲员工', org.id, first.id);
  const b = await hire(world, '乙员工', org.id, second.id);
  const currentHead = async () => {
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenant}, true)`);
      return tx.execute(sql`SELECT ids[selected]::text AS head FROM f648_relation.read_slots(${tenant}, false)`);
    });
    const values = Array.isArray(result) ? result : (result as { rows: unknown[] }).rows;
    return (values[0] as { head: string }).head;
  };
  const append = (updates: readonly (readonly [employeeId: string, managerId: string])[]) =>
    withTenant(db, tenant, async (tx) => {
      for (const [employee, manager] of updates)
        await tx.execute(sql`
          INSERT INTO employment_payload_versions
          SELECT (jsonb_populate_record(NULL::employment_payload_versions, to_jsonb(p) || jsonb_build_object(
            'id', gen_random_uuid(), 'version_no', p.version_no + 1, 'previous_version_id', p.id,
            'is_record_snapshot', true, 'command_id', ${randomUUID()}::text, 'trigger_business_id', p.business_id,
            'direct_manager_id', ${manager}::uuid
          ))).*
          FROM employment_payload_versions p WHERE p.tenant_id = ${tenant} AND p.employee_id = ${employee}
          ORDER BY p.version_no DESC LIMIT 1
        `);
    });
  const reports = async (employee: string) => {
    const result = await withTenant(db, tenant, (tx) =>
      tx.execute(sql`
        SELECT (public.f648_relation_counts(${tenant}, ${employee}, '2026-10-01')->>'reports')::int AS reports
      `),
    );
    const values = Array.isArray(result) ? result : (result as { rows: unknown[] }).rows;
    return (values[0] as { reports: number }).reports;
  };

  const before = await currentHead();
  await append([
    [a.id, second.id],
    [b.id, first.id],
  ]);
  expect(await currentHead()).toBe(before);
  expect(await reports(first.id)).toBe(1);
  expect(await reports(second.id)).toBe(1);

  await append([[a.id, first.id]]);
  expect(await currentHead()).not.toBe(before);
  expect(await reports(first.id)).toBe(2);
  expect(await reports(second.id)).toBe(0);
});
