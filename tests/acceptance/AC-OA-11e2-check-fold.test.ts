/**
 * BE-11e-2 ⑦（DEC-1149）：路由 7 整单校验的编制问题（基线变化等，源自编制对象现状）按编制读授权折叠——
 * 当前操作人读不到该组织的编制时，沿用隐藏行的通用问题（F-339 ②），不带编制原因；读得到时照常给出。
 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld, EST } from './AC-OA-11e-support.js';
import { only } from './AC-OA-head-support.js';

const testDb = useTestDb();
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** 已存编制行 +1；`changed` = 外部在生效日之前追加了新版本（行保存时的基线过期）。 */
async function world(label: string, changed: boolean) {
  const w = await estWorld(testDb().db, label);
  const capacity = await w.capacity(w.a, 5);
  await w.estAdd({ operation: 2, orgId: w.a, delta: 1 });
  if (changed) {
    const revision = ((await (await w.detail(capacity.id)).json()) as { revision: number }).revision;
    const res = await w.call('PATCH', `${EST}/capacities/${capacity.id}`, {
      ifMatch: revision,
      body: { effectiveDate: '2026-05-01', localCapacity: 6, inclusiveCapacity: 6 },
    });
    expect(res.status, await res.clone().text()).toBe(200);
  }
  return w;
}

type World = Awaited<ReturnType<typeof world>>;

async function checked(w: World) {
  const res = await w.check(w.view.id);
  const seen = new Map<string, string>();
  const text = (await res.text())
    .replaceAll(w.view.id, '<view>')
    .replace(UUID, (id) => seen.get(id) ?? (seen.set(id, `<id${seen.size + 1}>`), seen.get(id)!))
    .replace(/"revision":\d+/g, '"revision":0');
  return { status: res.status, text };
}

it('⑦ 编制读范围不含该组织：基线已变化的具体原因折叠成通用的隐藏行问题，不带编制原因与文案', async () => {
  const stale = await world('e2-check-stale', true);
  stale.access.establishment = only(stale.b);
  const hidden = await checked(stale);
  expect(hidden.status).toBe(200);
  expect(hidden.text).not.toContain('ORG_ADJUSTMENT_BASELINE_CHANGED');
  expect(hidden.text).not.toContain('编制基线');
  expect(hidden.text).toContain('ORG_ADJUSTMENT_HIDDEN_ROW_INVALID');
});

it('⑦ 对照：编制读范围含该组织时，基线已变化的问题照常列出', async () => {
  const [stale, fresh] = [await world('e2-check-stale-ctl', true), await world('e2-check-fresh-ctl', false)];
  const [shown, none] = [await checked(stale), await checked(fresh)];
  expect(shown.text).toContain('ORG_ADJUSTMENT_BASELINE_CHANGED');
  expect(none.text).not.toContain('ORG_ADJUSTMENT_BASELINE_CHANGED');
});
