/**
 * AC-TRF-75（F-036 S6′，设计 §6.8 末段）：HR 的人工写入夹在两次迟到落地之间，不在“交换先后结果相同”的承诺之内，
 * 行为单独固定：人工值不撤回，之后生效的命令照常按值匹配。目标 Z 是在途草稿（10-09，工作地继承 甲）。
 * 四条各自手写期望：先后（L1→L2 / L2→L1）× HR 改成 丁 / 改回 甲。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { 乙, 丙, 丁, 甲, multiLateScene } from './AC-TRF-70-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

async function interleave(order: 'L1-L2' | 'L2-L1', hr: string) {
  const s = await multiLateScene(database().db, `f036-s6p-75-${order}-${uniqueSuffix()}`);
  const l1 = await s.late('2026-10-05', 乙);
  const l2 = await s.late('2026-10-07', 丙);
  const z = await s.draft('2026-10-09');
  expect((await s.placeOf(z.id)).value).toBe(甲);
  const [first, second] = order === 'L1-L2' ? [l1, l2] : [l2, l1];
  expect(await s.approveAt(first, 0)).toMatchObject({ status: 'effective' });
  const afterFirst = (await s.placeOf(z.id)).value;
  await s.editDraft(z.id, hr);
  const rowsAfterEdit = await s.forwardRows(z.id);
  expect(await s.approveAt(second, 1)).toMatchObject({ status: 'effective' });
  return { s, z, l1, l2, afterFirst, rowsAfterEdit };
}

describe('AC-TRF-75 HR 改成 丁：人工值不撤回，两种先后都是 丁', () => {
  it.each([
    ['L1-L2', 乙],
    ['L2-L1', 丙],
  ] as const)(
    '先后 %s：第一笔落地后 Z 是 %s；HR 改 丁 后第二笔落地不再改 Z，也没有新的迟到来源行',
    async (order, mid) => {
      const r = await interleave(order, 丁);
      expect(r.afterFirst).toBe(mid);
      const place = await r.s.placeOf(r.z.id);
      expect(place.value).toBe(丁);
      expect(place.writer.kind).not.toBe('forward-update');
      expect(await r.s.forwardRows(r.z.id)).toBe(r.rowsAfterEdit);
    },
  );
});

describe('AC-TRF-75 HR 改回 甲：两种先后结果不同（已知行为，固定下来）', () => {
  it('先 L1 后 L2：L2 的变动前值是 乙，Z=甲 不命中，Z 保持 甲', async () => {
    const r = await interleave('L1-L2', 甲);
    expect(r.afterFirst).toBe(乙);
    const place = await r.s.placeOf(r.z.id);
    expect(place.value).toBe(甲);
    expect(place.writer.kind).not.toBe('forward-update');
    expect(await r.s.forwardRows(r.z.id)).toBe(r.rowsAfterEdit);
  });

  it('先 L2 后 L1：人工值不撤回；L1 命中 甲→乙，L2 的变动前值随 L1 插入变成 乙、再命中 乙→丙，Z=丙，审计列出 place', async () => {
    const r = await interleave('L2-L1', 甲);
    expect(r.afterFirst).toBe(丙);
    const place = await r.s.placeOf(r.z.id);
    expect(place.value).toBe(丙);
    expect(place.writer).toEqual({ kind: 'forward-update', source: r.l2.id, value: 丙 });
    const manual = (await r.s.audits(r.z.id)).map((e) => e.after?.overrodeManualIntent ?? []);
    expect(manual.at(-1)).toEqual(['place']);
  });
});
