/**
 * BE-11e-2 P2-4（§5.7 / §8.4）：带编停用组晚跑时，组内编制写入日仍是设计生效日 E，不是实际执行日；
 * 结束版本的起始日是 E（不被组内较晚的写入日顶替），源组织停用与编制结束同日；
 * §8.4 步骤④：整支编制先于组织停用写入；120 个期间的上限按整组计，不是按部门。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld } from './AC-OA-11e-support.js';
import { E } from './AC-OA-exec-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const DAY = 86_400_000;

it('P2-4 带编停用组晚跑三天：带编版本与结束版本都落在 E', async () => {
  const w = await estWorld(testDb().db, 'e2-write-day', { maintenanceMode: 'inclusive' });
  const target = await w.orgOn('带编目标B', w.b, '2020-01-01');
  const inclusive = (orgId: string, n: number) => w.capacity(orgId, n, { localCapacity: undefined });
  await inclusive(w.src, 2);
  await inclusive(w.sub, 2);
  await inclusive(target, 10);
  await w.hireIn(w.src);
  expect((await w.addStop({ transferTo: { orgId: target } })).status).toBe(201);
  await w.carryAll();
  await w.approve();
  w.advance(3 * DAY);
  expect((await w.run()).completed).toEqual([w.view.id]);
  const starts = (rows: { start_date: string }[]) => rows.map((v) => v.start_date);
  expect(starts(await w.ended([w.src, w.sub]))).toEqual([E, E]);
  expect(starts(await w.versions([target]))).toEqual(['2026-01-01', E]);
});

it('P2-4 步骤④：整支编制结束先于源组织停用写入（审计物理顺序）', async () => {
  const w = await estWorld(testDb().db, 'e2-step4-order');
  await w.capacity(w.src, 3, { inclusiveCapacity: 5 });
  await w.capacity(w.sub, 2);
  expect((await w.addItem(w.view.id, w.stop(w.src))).status).toBe(201);
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  const events = await w.inTenant(async (tx) =>
    resultRows<{ action: string; object_id: string }>(
      await tx.execute(sql`SELECT action, object_id FROM audit_events
        WHERE action IN ('establishment.capacity.end', 'org.update') ORDER BY ctid`),
    ),
  );
  const last = (match: (e: { action: string; object_id: string }) => boolean) => events.findLastIndex(match);
  const lastEnd = last((e) => e.action === 'establishment.capacity.end');
  expect(lastEnd).toBeGreaterThanOrEqual(0);
  expect(lastEnd).toBeLessThan(last((e) => e.action === 'org.update' && e.object_id === w.src));
});

it('P2-4 120 个期间按整组计：源与子部门各 61 个期间 → 整组失败、组织不停用、不留编制结束', async () => {
  const w = await estWorld(testDb().db, 'e2-cap-per-group');
  for (const orgId of [w.src, w.sub])
    await w.inTenant((tx) =>
      tx.execute(sql`WITH o AS (
          INSERT INTO establishment_objects(tenant_id, org_id, scheme_id, period_start, period_end)
          SELECT ${w.tenant.id}::uuid, ${orgId}::uuid, ${w.scheme.id}::uuid, '2030-01-01'::date + g,
            '2030-01-01'::date + g
          FROM generate_series(0, 60) g RETURNING id, period_start
        )
        INSERT INTO establishment_versions(tenant_id, object_id, version_no, start_date, inclusive_capacity)
        SELECT ${w.tenant.id}::uuid, o.id, 1, o.period_start, 1 FROM o`),
    );
  expect((await w.addItem(w.view.id, w.stop(w.src))).status).toBe(201);
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect(JSON.stringify([...(await w.outcomes(w.view.id)).values()])).toContain('120');
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: true });
  expect(await w.ended([w.src, w.sub])).toEqual([]);
});
