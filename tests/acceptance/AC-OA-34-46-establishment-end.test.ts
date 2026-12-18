/** AC-OA-34 编制结束部分 / AC-OA-46：停用组织随执行结束整支编制（R2-T08 §5.7，四种组合、未来 E、重跑）。 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld, type EstWorld } from './AC-OA-11e-support.js';
import { E } from './AC-OA-exec-support.js';

const testDb = useTestDb();
const BEFORE = '2026-10-31';
const NEXT = { periodStart: '2027-01-01', effectiveDate: '2027-01-01' };

/** 源部门 3 / 5、子部门 2 / 2，源部门另有下一周期对象；返回源与子部门的对象 ID。 */
async function seedCapacities(w: EstWorld) {
  const src = await w.capacity(w.src, 3, { inclusiveCapacity: 5 });
  const sub = await w.capacity(w.sub, 2);
  const next = await w.capacity(w.src, 3, { inclusiveCapacity: 5, ...NEXT });
  return { src: src.id, sub: sub.id, next: next.id };
}

/** 保存停用行；有转移目标时源部门先有一名在职员工。返回停用行 ID。 */
async function stopRow(w: EstWorld, transfer: boolean) {
  if (transfer) {
    await w.hireIn(w.src);
    expect((await w.addStop()).status).toBe(201);
  } else {
    expect((await w.addItem(w.view.id, w.stop(w.src))).status).toBe(201);
  }
  return (await w.rows(w.view.id)).find((row) => row.adjust_type === 3 && !row.cascaded_from_item_id)!.id;
}

const COMBOS = [
  ['不勾选同步 · 无转移目标', false, false],
  ['勾选同步 · 无转移目标', true, false],
  ['不勾选同步 · 有转移目标', false, true],
  ['勾选同步 · 有转移目标', true, true],
] as const;

it.each(COMBOS)(
  'AC-OA-46 %s：整支编制结束，当前读取不再出现，版本历史保留 ended，E 前仍可读',
  async (_name, sync, transfer) => {
    const w = await estWorld(testDb().db, 'oa46-end');
    const objects = await seedCapacities(w);
    const lead = await stopRow(w, transfer);
    if (sync) await w.syncTicked(lead);
    await w.approve();
    expect((await w.run()).completed).toEqual([w.view.id]);
    expect(await w.orgAt(w.src)).toMatchObject({ enabled: false });

    expect(await w.listed(w.src)).toEqual([]);
    expect(await w.listed(w.sub)).toEqual([]);
    expect((await w.detail(objects.src)).status).toBe(404);
    expect((await w.detail(objects.sub)).status).toBe(404);
    expect(await w.listed(w.src, '2027-02-01')).toEqual([]);
    expect(await w.listed(w.src, BEFORE)).toHaveLength(1);
    expect((await w.detail(objects.src, BEFORE)).status).toBe(200);

    const ended = await w.ended([w.src, w.sub]);
    expect(ended.map((v) => [v.object_id, v.start_date, v.local_capacity, v.inclusive_capacity]).sort()).toEqual(
      [
        [objects.src, E, 3, 5],
        [objects.sub, E, 2, 2],
        [objects.next, NEXT.periodStart, 3, 5],
      ].sort(),
    );
    const history = await w.versions([w.src]);
    expect(history.filter((v) => v.object_id === objects.src).map((v) => v.version_no)).toEqual([1, 2]);
  },
);

it('AC-OA-46 执行组重跑与崩溃重做都不重复追加结束版本', async () => {
  const w = await estWorld(testDb().db, 'oa46-rerun');
  await seedCapacities(w);
  const lead = await stopRow(w, false);
  await w.approve();
  await expect(
    w.run({
      hooks: {
        afterGroup: ({ id }) => {
          if (id === lead) throw new Error('编制结束提交后中断');
        },
      },
    }),
  ).rejects.toThrow('编制结束提交后中断');
  w.advance();
  const once = await w.ended([w.src, w.sub]);
  expect(once).toHaveLength(3);
  await w.run();
  w.advance();
  await w.run();
  expect(await w.ended([w.src, w.sub])).toEqual(once);
});

it('AC-OA-34 整支停用：子部门编制与源部门一起结束；未建编制的组织不受影响', async () => {
  const w = await estWorld(testDb().db, 'oa34-end');
  const sub = await w.capacity(w.sub, 2);
  const keep = await w.capacity(w.b, 4);
  await stopRow(w, false);
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect((await w.ended([w.sub])).map((v) => v.object_id)).toEqual([sub.id]);
  expect(await w.ended([w.b])).toEqual([]);
  expect((await w.detail(keep.id)).status).toBe(200);
});
