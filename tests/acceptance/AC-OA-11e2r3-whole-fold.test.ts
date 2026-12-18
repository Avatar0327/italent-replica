/**
 * BE-11e-2 第 3 轮 P2-4（DEC-1149⑦、DEC-1016）：整单校验先收集全部问题、折叠隐藏行，再从公开结果选状态 / 原因 / 文案。
 * 同意前：可见编制行基线已变（409 业务阻断照旧）+ 一条编制读范围外的隐藏行也失败——隐藏行是“基线变化”还是“增减后为负”，
 * 公开的 409 信封必须同形（都带同一条隐藏汇总），不能由隐藏问题的种类决定汇总进不进信封。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld, EST } from './AC-OA-11e-support.js';
import { only } from './AC-OA-head-support.js';

const testDb = useTestDb();
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

type Hidden = 'stale' | 'negative';

/** a、b 各有编制且各一行“调整 -1”；提交后让 a 行基线变化，b 行按 `hidden` 变化，再把编制读范围收窄到 a，由审批人同意。 */
async function scene(label: string, hidden: Hidden, narrow = true) {
  const w = await estWorld(testDb().db, label);
  const capacities = { a: await w.capacity(w.a, 5), b: await w.capacity(w.b, 5) };
  await w.estAdd({ operation: 2, orgId: w.a, delta: -1 });
  const rowB = await w.estAdd({ operation: 2, orgId: w.b, delta: -1 });
  const revisionOf = async (id: string) => ((await (await w.detail(id)).json()) as { revision: number }).revision;
  const revisions = { a: await revisionOf(capacities.a.id), b: await revisionOf(capacities.b.id) };
  await w.submitted(w.view.id);
  const stale = async (key: 'a' | 'b') => {
    const res = await w.call('PATCH', `${EST}/capacities/${capacities[key].id}`, {
      ifMatch: revisions[key],
      body: { effectiveDate: '2026-05-01', localCapacity: 6, inclusiveCapacity: 6 },
    });
    expect(res.status, await res.clone().text()).toBe(200);
  };
  await stale('a');
  if (hidden === 'stale') await stale('b');
  // 夹具：直接把 b 行改成增减后为负（基线版本不变），模拟提交后才出现的单行校验失败
  else
    await w.inTenant((tx) =>
      tx.execute(sql`UPDATE org_adjustment_establishment_items SET delta = -100 WHERE id = ${rowB}`),
    );
  if (narrow) w.access.establishment = only(w.a);
  const res = await w.act(w.view.id, w.hrbp, 'approve');
  const seen = new Map<string, string>();
  const text = (await res.text())
    .replaceAll(w.view.id, '<view>')
    .replace(UUID, (id) => seen.get(id) ?? (seen.set(id, `<id${seen.size + 1}>`), seen.get(id)!))
    .replace(/"revision":\d+/g, '"revision":0');
  return { status: res.status, text };
}

it('P2-4 同意前：可见行基线变化 + 隐藏行基线变化 / 隐藏行增减后为负，公开 409 信封同形且都带隐藏汇总', async () => {
  const stale = await scene('e2r3-fold-stale', 'stale');
  const negative = await scene('e2r3-fold-negative', 'negative');
  expect(stale.status, stale.text).toBe(409);
  expect(negative).toEqual(stale);
  expect(stale.text).toContain('ORG_ADJUSTMENT_BASELINE_CHANGED');
  expect(stale.text).toContain('ORG_ADJUSTMENT_HIDDEN_ROW_INVALID');
});

it('P2-4 对照：两行都在编制读范围内时，可见基线变化照旧 409 业务阻断', async () => {
  const visible = await scene('e2r3-fold-visible', 'negative', false);
  expect(visible.status, visible.text).toBe(409);
  expect(visible.text).toContain('ORG_ADJUSTMENT_BASELINE_CHANGED');
  expect(visible.text).not.toContain('ORG_ADJUSTMENT_HIDDEN_ROW_INVALID');
});
