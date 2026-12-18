/**
 * AC-TRF-70（F-036 S6′ 第 2 轮，设计 §6.8）：如期视图按完整位置（计划日 + 操作序号）找直接前驱，
 * 同日操作序号更小的记录排在迟到之前、不被重放（review r1 P2-1）。
 * 全部经真实审批入口，两种批准顺序结果必须相同。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { 乙, 丙, 丁, 甲, multiLateScene } from './AC-TRF-70-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const label = (name: string) => `f036-s6p-70v-${name}-${uniqueSuffix()}`;
const orders = ['L1-L2', 'L2-L1'] as const;

/** 来源业务 ID 随场景各不相同：按“是 L1 / L2 / 无”归一，才能跨场景比较。 */
const normalize = (value: unknown, ids: Record<string, string>) =>
  Object.entries(ids).reduce((text, [name, id]) => text.replaceAll(id, name), JSON.stringify(value));

describe('AC-TRF-70 视图前驱按完整位置：L1 与 L2 之间有按期调动 丁', () => {
  async function run(order: (typeof orders)[number]) {
    const s = await multiLateScene(database().db, label(`mid-${order}`));
    const l1 = await s.late('2026-10-05', 乙);
    const l2 = await s.late('2026-10-07', 丙);
    const ding = await s.direct('2026-10-06', { place: 丁 });
    const x = await s.direct('2026-10-08', {});
    expect((await s.placeOf(x.id)).value).toBe(丁);
    for (const [index, target] of (order === 'L1-L2' ? [l1, l2] : [l2, l1]).entries())
      expect(await s.approveAt(target, index)).toMatchObject({ status: 'effective' });
    const ids = { L1: l1.id, L2: l2.id, DING: ding.id, X: x.id };
    return {
      s,
      ids,
      places: {
        l1: await s.placeOf(l1.id),
        l2: await s.placeOf(l2.id),
        ding: await s.placeOf(ding.id),
        x: await s.placeOf(x.id),
      },
    };
  }
  const results = new Map<string, Awaited<ReturnType<typeof run>>>();

  it.each(orders)('顺序 %s：X 的直接前驱是 丁，被 L2 的 丁→丙 替换；L1 的 乙 不插进来', async (order) => {
    const r = await run(order);
    results.set(order, r);
    expect(r.places.x.value).toBe(丙);
    expect(r.places.x.writer).toEqual({ kind: 'forward-update', source: r.ids.L2, value: 丙 });
    expect(r.places.ding.value).toBe(丁);
    expect(r.places.l1.value).toBe(乙);
    expect(r.places.l2.value).toBe(丙);
  });

  it('两种批准顺序下字段值与来源折叠状态完全相同', async () => {
    const [a, b] = orders.map((order) => results.get(order)!);
    expect(a && b).toBeTruthy();
    expect(normalize(a!.places, a!.ids)).toEqual(normalize(b!.places, b!.ids));
  });
});

describe('AC-TRF-70 同日操作序号更小的记录排在迟到之前：不被重放', () => {
  async function run(order: (typeof orders)[number]) {
    const s = await multiLateScene(database().db, label(`same-day-${order}`));
    // X 先提交（操作序号小）、计划日与 L2 同为 10-07，按期批准；它排在 L2 之前，是 L2 的前驱。
    const x = await s.submit('2026-10-07', {});
    const l1 = await s.late('2026-10-05', 乙);
    const l2 = await s.late('2026-10-07', 丙);
    const approved = await s.approveRaw(x, '2026-10-07T02:00:00Z');
    expect(approved.status, await approved.clone().text()).toBe(200);
    expect((await s.placeOf(x.id)).value).toBe(甲);
    for (const [index, target] of (order === 'L1-L2' ? [l1, l2] : [l2, l1]).entries())
      expect(await s.approveAt(target, index)).toMatchObject({ status: 'effective' });
    const ids = { L1: l1.id, L2: l2.id, X: x.id };
    return { ids, places: { l2: await s.placeOf(l2.id), x: await s.placeOf(x.id) } };
  }
  const results = new Map<string, Awaited<ReturnType<typeof run>>>();

  it.each(orders)('顺序 %s：X 随 L1 变成 乙，L2 的 乙→丙 不替换排在它之前的 X', async (order) => {
    const r = await run(order);
    results.set(order, r);
    expect(r.places.x.value).toBe(乙);
    expect(r.places.x.writer).toEqual({ kind: 'forward-update', source: r.ids.L1, value: 乙 });
    expect(r.places.l2.value).toBe(丙);
  });

  it('两种批准顺序下结果相同', async () => {
    const [a, b] = orders.map((order) => results.get(order)!);
    expect(normalize(a!.places, a!.ids)).toEqual(normalize(b!.places, b!.ids));
  });
});

describe('AC-TRF-70 同日在审申请排在迟到之前：按完整位置重放，不被后落地的 L2 替换（review r2 P2-1）', () => {
  async function run(order: (typeof orders)[number]) {
    const s = await multiLateScene(database().db, label(`inflight-${order}`));
    // X 先提交并一直在审（操作序号小）、计划日与 L2 同为 10-07：位置在 L2 之前，是 L1 之后、L2 之前的普通在途申请。
    const x = await s.submit('2026-10-07', {});
    const l1 = await s.late('2026-10-05', 乙);
    const l2 = await s.late('2026-10-07', 丙);
    expect((await s.placeOf(x.id)).value).toBe(甲);
    for (const [index, target] of (order === 'L1-L2' ? [l1, l2] : [l2, l1]).entries())
      expect(await s.approveAt(target, index)).toMatchObject({ status: 'effective' });
    const ids = { L1: l1.id, L2: l2.id, X: x.id };
    return { ids, x, s, places: { l2: await s.placeOf(l2.id), x: await s.placeOf(x.id) } };
  }
  const results = new Map<string, Awaited<ReturnType<typeof run>>>();

  it.each(orders)('顺序 %s：X 仍在审，值随 L1 变成 乙、来源 L1；L2 的 乙→丙 不替换排在它之前的 X', async (order) => {
    const r = await run(order);
    results.set(order, r);
    expect(r.places.x.value).toBe(乙);
    expect(r.places.x.writer).toEqual({ kind: 'forward-update', source: r.ids.L1, value: 乙 });
    expect(r.places.l2.value).toBe(丙);
  });

  it('两种批准顺序下 X 的值与来源折叠状态完全相同，且 X 仍在审批中、可在刷新后的实例上批准', async () => {
    const [a, b] = orders.map((order) => results.get(order)!);
    expect(normalize(a!.places, a!.ids)).toEqual(normalize(b!.places, b!.ids));
    for (const r of [a!, b!]) {
      expect(await r.s.w.business(r.x.id)).toMatchObject({ status: 'in_review' });
      const view = await r.s.w.instanceOf(r.x.id);
      const approved = await r.s.approveRaw(
        { id: r.x.id, view, taskId: r.s.w.pending(view)[0]!.id },
        '2026-10-13T02:00:00Z',
      );
      expect(approved.status, await approved.clone().text()).toBe(200);
    }
  });
});
