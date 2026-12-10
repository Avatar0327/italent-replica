/**
 * AC-TRF-70（F-036 S6′ 第 3 轮，设计 §6.8，review r2 P2-3）：撤回后没有命中任何命令的字段，也要恢复撤回前的值与来源。
 * 在途申请 Z（10-09，部门、职位与 L1 的变动前值不同）：L1（10-05）同时换部门、职位和工作地，按 DEC-120 整单跳过 Z；
 * L2（10-07）只换工作地 丙。先批 L2 时 Z 先被 L2 改成 丙；之后 L1 落地、L2 重放，两者都没命中 Z，
 * Z 的工作地必须撤回到 甲（与先批 L1 再批 L2 的依次落地结果相同）。全部经真实审批入口。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { 乙, 丙, 甲, multiLateScene } from './AC-TRF-70-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const orders = ['L1-L2', 'L2-L1'] as const;

async function scene(order: (typeof orders)[number]) {
  const s = await multiLateScene(database().db, `f036-s6p-70o-${order}-${uniqueSuffix()}`);
  const [positionFrom, positionTo] = [await s.position(s.from), await s.position(s.to)];
  const l1 = await s.submit('2026-10-05', { departmentId: s.to, positionId: positionTo, place: 乙 });
  const l2 = await s.late('2026-10-07', 丙);
  const z = await s.submit('2026-10-09', { departmentId: s.from, positionId: positionFrom });
  expect(await s.placeOf(z.id)).toMatchObject({ value: 甲 });
  // 先落地的一笔会按值替换在审的另一笔（部门、职位），推进它的实例版本：后批的一笔取最新实例再批（DEC-1183）。
  for (const [index, target] of (order === 'L1-L2' ? [l1, l2] : [l2, l1]).entries()) {
    const view = await s.w.instanceOf(target.id);
    expect(await s.approveAt({ ...target, view, taskId: s.w.pending(view)[0]!.id }, index)).toMatchObject({
      status: 'effective',
    });
  }
  return { s, l1, l2, z, place: await s.placeOf(z.id), ledger: await s.ledgerOf(z.id) };
}

describe('AC-TRF-70 仅撤回的字段：L1 整单跳过 Z，L2 重放也没命中', () => {
  const results = new Map<string, Awaited<ReturnType<typeof scene>>>();

  it.each(orders)('顺序 %s：Z 的工作地是 甲（L1 整单跳过、L2 的 乙→丙 不命中 甲）', async (order) => {
    const r = await scene(order);
    results.set(order, r);
    expect(r.place.value).toBe(甲);
    // L2 的写入已撤回：没有任何未被撤回的向后更新来源指向 L2。
    expect(r.place.writer.source).not.toBe(r.l2.id);
    expect((await r.s.w.business(r.z.id)).fields).toMatchObject({ place: 甲 });
  });

  it('两种批准顺序下 Z 的值与有效来源相同', () => {
    const [a, b] = orders.map((order) => results.get(order)!);
    expect(a!.place.value).toBe(b!.place.value);
    expect(a!.place.writer.kind).toBe(b!.place.writer.kind);
    expect(a!.place.writer.value).toBe(b!.place.writer.value);
  });
});
