import { randomUUID } from 'node:crypto';
import { sql, withPlatform, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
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
