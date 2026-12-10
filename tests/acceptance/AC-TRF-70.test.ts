/**
 * AC-TRF-70（F-036 S6′，设计 §6.8、DEC-1128 去掉条件 g）：同一周期内多笔迟到调动自动重建，
 * 结果只取决于最终时间轴与人工写入，与迟到落地的先后无关。
 * AC-TRF-74（前序是迟到调动）并入下方“三笔迟到”一组：L3 的前序 L2 本身是迟到调动，L3 落地不再等 L2 在原位置先“稳定”，
 * 任意落地顺序都直接重建；AC-TRF-74 的断言在该组以 6 种顺序逐一覆盖，不另设文件。
 * 目标三形：X 继承来的 甲 → 丙；Y 人工填的 乙 → 丙（审计列出 overrodeManualIntent）；V 人工填的 丁 → 丁（零写入）。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { 乙, 丙, 丁, 戊, 甲, multiLateScene } from './AC-TRF-70-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const label = (name: string) => `f036-s6p-70-${name}-${uniqueSuffix()}`;

async function run(order: 'L1-L2' | 'L2-L1') {
  const s = await multiLateScene(database().db, label(order));
  const l1 = await s.late('2026-10-05', 乙);
  const l2 = await s.late('2026-10-07', 丙);
  const x = await s.direct('2026-10-09', {});
  const y = await s.direct('2026-10-10', { place: 乙 });
  const v = await s.direct('2026-10-11', { place: 丁 });
  expect((await s.placeOf(x.id)).value).toBe(甲);
  const sequence = order === 'L1-L2' ? [l1, l2] : [l2, l1];
  const landed = [];
  for (const [index, target] of sequence.entries()) landed.push(await s.approveAt(target, index));
  return { s, l1, l2, x, y, v, landed };
}

describe('AC-TRF-70 两笔迟到：目标三形在两种落地顺序下结果一致', () => {
  const results = new Map<string, Awaited<ReturnType<typeof run>>>();
  const places = async (r: Awaited<ReturnType<typeof run>>) => ({
    x: await r.s.placeOf(r.x.id),
    y: await r.s.placeOf(r.y.id),
    v: await r.s.placeOf(r.v.id),
  });

  it.each(['L1-L2', 'L2-L1'] as const)(
    '顺序 %s：X=丙（继承）、Y=丙（人工 乙）、V=丁（不动），迟到业务都已生效',
    async (order) => {
      const r = await run(order);
      results.set(order, r);
      for (const target of r.landed) expect(target).toMatchObject({ status: 'effective', effectiveDate: '2026-10-12' });
      expect(await r.s.placeOf(r.l1.id)).toMatchObject({ value: 乙 });
      expect(await r.s.placeOf(r.l2.id)).toMatchObject({ value: 丙 });
      const now = await places(r);
      expect(now.x.value).toBe(丙);
      expect(now.y.value).toBe(丙);
      expect(now.v.value).toBe(丁);
      // X、Y 最后写入者都是 L2 的传播（来源业务 L2、值 丙），V 仍是 HR 填的 丁，来源行没有被动过。
      expect(now.x.writer).toEqual({ kind: 'forward-update', source: r.l2.id, value: 丙 });
      expect(now.y.writer).toEqual({ kind: 'forward-update', source: r.l2.id, value: 丙 });
      expect(now.v.writer).toMatchObject({ value: 丁 });
      expect(now.v.writer.kind).not.toBe('forward-update');
      // Y 的 乙 是人工填的，被 L2 按值替换：审计列出该字段；X 是继承来的，不算人工意图。
      const y = (await r.s.audits(r.y.id)).map((e) => e.after?.overrodeManualIntent ?? []);
      expect(y.at(-1)).toEqual(['place']);
      const x = (await r.s.audits(r.x.id)).map((e) => e.after?.overrodeManualIntent ?? []);
      expect(x.at(-1)).toEqual([]);
      // V 没有任何向后更新审计。
      expect(await r.s.audits(r.v.id)).toEqual([]);
    },
  );

  it('两种顺序下三个目标的字段值与来源折叠状态完全相同（行数可以不同）', async () => {
    const [a, b] = [results.get('L1-L2'), results.get('L2-L1')];
    expect(a && b).toBeTruthy();
    const [pa, pb] = await Promise.all([places(a!), places(b!)]);
    // 来源业务 ID 随场景各不相同，按“是 L1 / L2 / 无”归一后比较。
    const norm = (p: Awaited<ReturnType<typeof places>>, r: NonNullable<typeof a>) =>
      JSON.parse(JSON.stringify(p).replaceAll(r.l1.id, 'L1').replaceAll(r.l2.id, 'L2')) as unknown;
    expect(norm(pa, a!)).toEqual(norm(pb, b!));
  });

  it.each(['L1-L2', 'L2-L1'] as const)(
    '顺序 %s：再次触发（定时任务、重试已生效的业务）不加版本、来源行与传播命令',
    async (order) => {
      const r = results.get(order) ?? (await run(order));
      const before = await r.s.counts();
      expect(await r.s.runScheduler('2026-10-13T01:00:00Z')).toMatchObject({ failed: [], errors: [] });
      expect((await r.s.retry(r.l1, '2026-10-13T02:00:00Z')).status).toBe(409);
      expect((await r.s.retry(r.l2, '2026-10-13T03:00:00Z')).status).toBe(409);
      expect(await r.s.counts()).toEqual(before);
    },
  );

  it.each(['L1-L2', 'L2-L1'] as const)('顺序 %s：每笔迟到恰好一条 late-execution 传播命令', async (order) => {
    const r = results.get(order) ?? (await run(order));
    expect((await r.s.counts()).late).toBe(2);
  });
});

describe('AC-TRF-70 三笔迟到：互不阻塞、无需 HR 介入，6 种落地顺序结果相同；前序本身是迟到调动', () => {
  const orders: readonly (readonly (1 | 2 | 3)[])[] = [
    [1, 2, 3],
    [1, 3, 2],
    [2, 1, 3],
    [2, 3, 1],
    [3, 1, 2],
    [3, 2, 1],
  ];
  it.each(orders)(
    '落地顺序 L%d → L%d → L%d：X 与 Y 取到链上最后一笔的 戊，V 不动，没有生效失败待办',
    async (...order) => {
      const s = await multiLateScene(database().db, label(`three-${order.join('')}`));
      const late = [await s.late('2026-10-05', 乙), await s.late('2026-10-07', 丙), await s.late('2026-10-08', 戊)];
      const x = await s.direct('2026-10-09', {});
      const y = await s.direct('2026-10-10', { place: 丙 });
      const v = await s.direct('2026-10-11', { place: 丁 });
      for (const [index, n] of order.entries()) {
        expect(await s.approveAt(late[n - 1]!, index)).toMatchObject({ status: 'effective' });
      }
      expect(await s.todos()).toEqual([]);
      expect((await s.placeOf(x.id)).value).toBe(戊);
      // Y 人工填的 丙 恰好等于 L3 的变动前值（视图里 L2 的值），被 L3 按值替换为 戊。
      expect((await s.placeOf(y.id)).value).toBe(戊);
      expect((await s.placeOf(v.id)).value).toBe(丁);
      expect((await s.counts()).late).toBe(3);
    },
  );
});
