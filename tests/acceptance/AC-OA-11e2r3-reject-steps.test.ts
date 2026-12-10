/**
 * BE-11e-2 第 3 轮 P2-7（DEC-1016、DEC-1152）：范围外的真实行与陌生 ID 走同一套拒绝步骤。
 * 范围外真实行不得在 guard.before 先退出（陌生 ID 还要查台账与行是否存在）：两者状态码、响应原文（逐字节）与
 * 实际查询语句条数都相同。覆盖职位明细带过期 revision 的修改 / 删除 / 刷新基线、编制与职位的占键出口；
 * 合法删除成功后的同键重放仍 200。
 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { countingDb, estWorld } from './AC-OA-11e-support.js';
import { BASE, expectError, only } from './AC-OA-head-support.js';

const testDb = useTestDb();

async function world(label: string) {
  const counter = countingDb(testDb().db);
  const w = await estWorld(counter.db, label);
  const created = await w.call('POST', `${BASE}/${w.view.id}/position-items`, {
    ifMatch: (await w.stored(w.view.id))!.revision,
    body: { adjustType: 1, name: '合成职位', postId: w.post.id, orgId: w.a },
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const position = ((await created.json()) as { items: { id: string }[] }).items[0]!.id;
  /** 发一次请求，记下状态码、响应原文与本次的查询语句条数。 */
  const measured = async (send: () => Promise<Response>) => {
    counter.reset();
    const res = await send();
    return { status: res.status, text: await res.text(), statements: counter.count() };
  };
  return { w, position, measured };
}

type Send = (w: Awaited<ReturnType<typeof world>>['w'], itemId: string, stale: number) => Promise<Response>;

const staleSends: Record<string, Send> = {
  修改: (w, itemId, stale) =>
    w.call('PATCH', `${BASE}/${w.view.id}/position-items/${itemId}`, { ifMatch: stale, body: { name: '改名' } }),
  删除: (w, itemId, stale) => w.call('DELETE', `${BASE}/${w.view.id}/position-items/${itemId}`, { ifMatch: stale }),
  刷新基线: (w, itemId, stale) =>
    w.call('POST', `${BASE}/${w.view.id}/items/position/${itemId}/rebase`, { ifMatch: stale, body: {} }),
};

for (const [name, send] of Object.entries(staleSends))
  it(`P2-7 职位明细${name}带过期 revision：范围外真实行与陌生 ID → 同一 404、原文逐字节相同、语句条数相同`, async () => {
    const { w, position, measured } = await world(`e2r3-stale-${name}`);
    const stale = (await w.stored(w.view.id))!.revision - 1;
    // 对照：范围内的真实行带过期 revision 是 409 版本冲突
    await expectError(await send(w, position, stale), 409, 'REVISION_CONFLICT');
    w.access.position = only(w.b);
    await measured(() => send(w, randomUUID(), stale)); // 预热：两次度量处在同一缓存状态
    const real = await measured(() => send(w, position, stale));
    const stranger = await measured(() => send(w, randomUUID(), stale));
    expect(real.status, real.text).toBe(404);
    expect(stranger).toEqual(real);
  });

it('P2-7 编制明细删除占键：范围外真实行与陌生 ID → 同一 404、原文逐字节相同、语句条数相同；合法行同键异内容仍 409', async () => {
  const { w, measured } = await world('e2r3-occupied-est');
  await w.capacity(w.a, 5);
  await w.capacity(w.b, 5);
  const row = await w.estAdd({ operation: 2, orgId: w.a, delta: -1 });
  const other = await w.estAdd({ operation: 2, orgId: w.b, delta: -1 });
  const key = `e2r3-occupied-est-${randomUUID()}`;
  const del = (itemId: string) => w.estSend('DELETE', `/${itemId}`, undefined, undefined, key);
  expect((await del(other)).status).toBe(200);
  await expectError(await del(row), 409, 'IDEMPOTENCY_CONFLICT');
  w.access.establishment = only(w.b);
  await measured(() => del(randomUUID()));
  const real = await measured(() => del(row));
  const stranger = await measured(() => del(randomUUID()));
  expect(real.status, real.text).toBe(404);
  expect(stranger).toEqual(real);
});

it('P2-7 职位明细删除占键：范围外真实行与陌生 ID → 同一 404、原文逐字节相同、语句条数相同', async () => {
  const { w, position, measured } = await world('e2r3-occupied-pos');
  const second = await w.call('POST', `${BASE}/${w.view.id}/position-items`, {
    ifMatch: (await w.stored(w.view.id))!.revision,
    body: { adjustType: 1, name: '合成职位乙', postId: w.post.id, orgId: w.b },
  });
  expect(second.status, await second.clone().text()).toBe(201);
  const other = ((await second.json()) as { items: { id: string }[] }).items.at(-1)!.id;
  const key = `e2r3-occupied-pos-${randomUUID()}`;
  const del = async (itemId: string) =>
    w.call('DELETE', `${BASE}/${w.view.id}/position-items/${itemId}`, {
      ifMatch: (await w.stored(w.view.id))!.revision,
      idempotencyKey: key,
    });
  expect((await del(other)).status).toBe(200);
  await expectError(await del(position), 409, 'IDEMPOTENCY_CONFLICT');
  w.access.position = only(w.b);
  await measured(() => del(randomUUID()));
  const real = await measured(() => del(position));
  const stranger = await measured(() => del(randomUUID()));
  expect(real.status, real.text).toBe(404);
  expect(stranger).toEqual(real);
});

it('P2-7 对照：合法删除成功后同键重放仍 200（编制与职位各一次）', async () => {
  const { w, position } = await world('e2r3-legit-replay');
  await w.capacity(w.a, 5);
  const row = await w.estAdd({ operation: 2, orgId: w.a, delta: -1 });
  const estKey = `e2r3-legit-est-${randomUUID()}`;
  // 同键重放须带首次的 If-Match：revision 在指纹里，删除后再取当前值就成了同键异内容
  const estIfMatch = (await w.stored(w.view.id))!.revision;
  const estFirst = await w.estSend('DELETE', `/${row}`, undefined, estIfMatch, estKey);
  expect(estFirst.status, await estFirst.clone().text()).toBe(200);
  const estReplay = await w.estSend('DELETE', `/${row}`, undefined, estIfMatch, estKey);
  expect(estReplay.status, await estReplay.clone().text()).toBe(200);
  expect(await estReplay.json()).toEqual(await estFirst.json());
  const posKey = `e2r3-legit-pos-${randomUUID()}`;
  const ifMatch = (await w.stored(w.view.id))!.revision;
  const del = () =>
    w.call('DELETE', `${BASE}/${w.view.id}/position-items/${position}`, { ifMatch, idempotencyKey: posKey });
  const posFirst = await del();
  expect(posFirst.status, await posFirst.clone().text()).toBe(200);
  const posReplay = await del();
  expect(posReplay.status, await posReplay.clone().text()).toBe(200);
  expect(await posReplay.json()).toEqual(await posFirst.json());
});
