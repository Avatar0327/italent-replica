/**
 * BE-11e-2 P2-4（§5.7 / §8.4）：带编停用组晚跑时，组内编制写入日仍是设计生效日 E，不是实际执行日；
 * 结束版本的起始日是 E（不被组内较晚的写入日顶替），源组织停用与编制结束同日。
 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld } from './AC-OA-11e-support.js';
import { E } from './AC-OA-exec-support.js';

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
