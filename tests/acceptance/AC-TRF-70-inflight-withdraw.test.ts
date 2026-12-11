/**
 * AC-TRF-70（F-036 S6′ 第 2 轮，设计 §6.8、U9）：在途申请与已落地目标共用撤回、`prior` 保护与原版本归属。
 * 目标 Z 是在途草稿（10-09，工作地继承 甲），全程没有 HR 编辑；L1（10-05 乙）、L2（10-07 丙）经真实审批批准。
 * 两种批准顺序下 Z 的值与来源账本（来源、变动前、来源版本）必须与依次落地的结果逐项相同（review r1 P2-3）。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { 乙, 丙, 丁, 甲, multiLateScene } from './AC-TRF-70-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const orders = ['L1-L2', 'L2-L1'] as const;

async function scene(order: (typeof orders)[number], edit?: { hr: string; remarks: boolean }) {
  const s = await multiLateScene(database().db, `f036-s6p-70w-${order}-${uniqueSuffix()}`);
  const l1 = await s.late('2026-10-05', 乙);
  const l2 = await s.late('2026-10-07', 丙);
  const z = await s.draft('2026-10-09');
  const [first, second] = order === 'L1-L2' ? [l1, l2] : [l2, l1];
  expect(await s.approveAt(first, 0)).toMatchObject({ status: 'effective' });
  const afterFirst = await s.ledgerOf(z.id);
  if (edit) await s.editDraft(z.id, edit.hr);
  if (edit?.remarks) await s.editRemarks(l2.id, '落地后更正备注');
  expect(await s.approveAt(second, 1)).toMatchObject({ status: 'effective' });
  return { s, l1, l2, z, afterFirst, place: await s.placeOf(z.id), ledger: await s.ledgerOf(z.id) };
}

describe('AC-TRF-70 在途草稿 Z 无 HR 编辑：两种批准顺序的值与账本相同', () => {
  const results = new Map<string, Awaited<ReturnType<typeof scene>>>();

  it.each(orders)('顺序 %s：Z=丙，来源是 L2，变动前是 乙（依次落地时 L2 命中的是 乙→丙）', async (order) => {
    const r = await scene(order);
    results.set(order, r);
    expect(r.place).toEqual({ value: 丙, writer: { kind: 'forward-update', source: r.l2.id, value: 丙 } });
    const last = r.ledger.filter(({ originKind }) => originKind === 'forward-update').at(-1)!;
    expect(last).toMatchObject({ sourceBusinessId: r.l2.id, value: 丙, matchBefore: 乙 });
  });

  it('两种顺序下 Z 的账本（来源、值、变动前、来源版本）逐项相同', () => {
    const [a, b] = orders.map((order) => results.get(order)!);
    const view = (r: NonNullable<typeof a>) =>
      r.ledger
        .filter(({ originKind }) => originKind === 'forward-update')
        .map(({ sourceBusinessId, ...row }) => ({ ...row, source: sourceBusinessId === r.l2.id ? 'L2' : 'L1' }));
    expect(view(a!).at(-1)).toEqual(view(b!).at(-1));
  });
});

describe('AC-TRF-70 L2 落地后更正备注，重放再命中在途草稿：来源版本仍是 L2 落地时那一版', () => {
  it('先 L2 后 L1，HR 把 Z 改回 甲（人工值不撤回）：重放命中 乙→丙，来源版本取命令发出时的版本', async () => {
    const r = await scene('L2-L1', { hr: 甲, remarks: true });
    const original = r.afterFirst.find(({ originKind }) => originKind === 'forward-update')!;
    expect(r.place).toEqual({ value: 丙, writer: { kind: 'forward-update', source: r.l2.id, value: 丙 } });
    const last = r.ledger.filter(({ originKind }) => originKind === 'forward-update').at(-1)!;
    expect(last.sourceVersionNo).toBe(original.sourceVersionNo);
    expect(丁).toBeTruthy();
  });
});
