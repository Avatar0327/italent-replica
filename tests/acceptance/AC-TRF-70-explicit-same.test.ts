/**
 * AC-TRF-70（F-036 S6′，DEC-1180 / 设计 §6.6）：首版显式填了“与前驱相同的值”的迟到申请，不因批准先后分叉。
 * L2（10-07）首版显式填 甲（与前驱相同），L1（10-05）把工作地改 乙。U1 选项 A（DEC-943 / DEC-269）按值替换：
 * 无论 L2 已落地还是仍在审批中，等于 L1 变动前（甲）的显式值都被替换成 乙，所以不需要为“值相同的显式覆盖”记台账项。
 * 两种批准顺序下 L2、Z 的工作地与来源账本（来源、值、变动前）逐项相同。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { 乙, 甲, multiLateScene, type MultiLateScene } from './AC-TRF-70-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const orders = ['L1-L2', 'L2-L1'] as const;

/** 在审的单被迟到替换后实例 revision 已前进：用刷新后的实例批准（DEC-1183）。 */
async function approveFresh(s: MultiLateScene, target: { id: string }, minute: number) {
  const view = await s.w.instanceOf(target.id);
  const [task] = s.w.pending(view);
  const at = `2026-10-12T02:${String(minute).padStart(2, '0')}:00Z`;
  const response = await s.approveRaw({ id: target.id, view, taskId: task!.id }, at);
  expect(response.status, await response.clone().text()).toBe(200);
}

async function scene(order: (typeof orders)[number]) {
  const s = await multiLateScene(database().db, `f036-s6p-70e-${order}-${uniqueSuffix()}`);
  const l1 = await s.late('2026-10-05', 乙);
  const l2 = await s.late('2026-10-07', 甲);
  const z = await s.draft('2026-10-09');
  const [first, second] = order === 'L1-L2' ? [l1, l2] : [l2, l1];
  await approveFresh(s, first, 0);
  await approveFresh(s, second, 1);
  const names = new Map([
    [l1.id, 'L1'],
    [l2.id, 'L2'],
  ]);
  const ledger = async (id: string) =>
    (await s.ledgerOf(id)).map(({ sourceBusinessId, ...row }) => ({
      ...row,
      source: sourceBusinessId ? (names.get(sourceBusinessId) ?? 'other') : null,
    }));
  const placeOf = async (id: string) => {
    const { value, writer } = await s.placeOf(id);
    const source = (writer as { source?: string }).source;
    return { value, writer: { ...writer, source: source ? (names.get(source) ?? 'other') : undefined } };
  };
  return {
    l1: { place: await placeOf(l1.id), ledger: await ledger(l1.id) },
    l2: { place: await placeOf(l2.id), ledger: await ledger(l2.id) },
    z: { place: await placeOf(z.id), ledger: await ledger(z.id) },
    status: [(await s.w.business(l1.id)).status, (await s.w.business(l2.id)).status],
  };
}

describe('AC-TRF-70 DEC-1180：L2 首版显式填 甲，先 L1 后 L2 / 先 L2 后 L1 结果逐项相同', () => {
  const results = new Map<string, Awaited<ReturnType<typeof scene>>>();

  it.each(orders)('顺序 %s：L2、Z 的工作地都是 乙，来源是 L1 的向后更新', async (order) => {
    const r = await scene(order);
    results.set(order, r);
    expect(r.status).toEqual(['effective', 'effective']);
    for (const target of [r.l2, r.z])
      expect(target.place).toEqual({ value: 乙, writer: { kind: 'forward-update', source: 'L1', value: 乙 } });
  });

  it('两种顺序下 L1、L2、Z 的工作地与来源账本逐项相同', () => {
    const [a, b] = orders.map((order) => results.get(order)!);
    expect(a!.l1).toEqual(b!.l1);
    expect(a!.l2).toEqual(b!.l2);
    expect(a!.z).toEqual(b!.z);
  });
});
