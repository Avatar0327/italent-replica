/**
 * BE-11e-2 ③（DEC-1144）：E3 回执的可读判定与编制详情同口径（对象级页面数据范围 `<对象>.detail`），
 * 实体级范围更宽、详情页范围更窄时，详情页看不到的后续版本对象既不拦也不计数。
 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld, EST } from './AC-OA-11e-support.js';
import { bodyOf, expectError, only } from './AC-OA-head-support.js';

const testDb = useTestDb();
const FUTURE = '2026-12-01';

/** 停用源组织的单据；源与子组织各有编制，外部在生效日之后追加了 V2（E3）。 */
async function laterVersions(label: string, withLater: boolean) {
  const w = await estWorld(testDb().db, label);
  const created = [await w.capacity(w.src, 3, { inclusiveCapacity: 5 }), await w.capacity(w.sub, 2)];
  expect((await w.addItem(w.view.id, w.stop(w.src))).status).toBe(201);
  for (const [index, { id }] of (withLater ? created : []).entries()) {
    const revision = ((await (await w.detail(id)).json()) as { revision: number }).revision;
    const res = await w.call('PATCH', `${EST}/capacities/${id}`, {
      ifMatch: revision,
      body: { effectiveDate: FUTURE, localCapacity: 3, inclusiveCapacity: index === 0 ? 6 : 3 },
    });
    expect(res.status, await res.clone().text()).toBe(200);
  }
  return w;
}

it('③ 实体级范围含源组织、详情页范围不含：后续版本对象不拦、结果同“没有后续版本”', async () => {
  const hidden = await laterVersions('e2-e3-detail-hidden', true);
  const none = await laterVersions('e2-e3-detail-none', false);
  hidden.access.establishmentDetail = only(hidden.b);
  none.access.establishmentDetail = only(none.b);
  const [shown, absent] = [await hidden.submit(hidden.view.id), await none.submit(none.view.id)];
  expect(shown.status, await shown.clone().text()).toBe(200);
  expect(absent.status).toBe(200);
});

it('③ 对照：详情页范围含源与子组织 → 409 并列出这两个对象', async () => {
  const w = await laterVersions('e2-e3-detail-visible', true);
  w.access.establishmentDetail = only(w.src, w.sub);
  const res = await w.submit(w.view.id);
  await expectError(res, 409, 'EST_FUTURE_VERSION_EXISTS');
  const { objects } = (await bodyOf(res)).error!.details as { objects: { orgId: string }[] };
  expect(objects.map((row) => row.orgId).sort()).toEqual([w.src, w.sub].sort());
});

/** 详情页范围只含“本人创建”（using_user，不含任何组织）。 */
const createdBy = (creatorId: string) => ({
  ...only(),
  terms: [{ dimension: 'using_user' as const, orgIds: [], personIds: [], creatorId }],
});

it('第2轮 P2-8 本人创建的编制对象：详情可读，E3 照拦并列出；他人创建的对象不拦、不计数', async () => {
  const mine = await laterVersions('e2r2-e3-creator-mine', true);
  mine.access.establishmentDetail = createdBy(mine.hr.id);
  const res = await mine.submit(mine.view.id);
  await expectError(res, 409, 'EST_FUTURE_VERSION_EXISTS');
  const { objects } = (await bodyOf(res)).error!.details as { objects: { orgId: string }[] };
  expect(objects.map((row) => row.orgId).sort()).toEqual([mine.src, mine.sub].sort());
  const others = await laterVersions('e2r2-e3-creator-other', true);
  others.access.establishmentDetail = createdBy(randomUUID());
  const passed = await others.submit(others.view.id);
  expect(passed.status, await passed.clone().text()).toBe(200);
});
