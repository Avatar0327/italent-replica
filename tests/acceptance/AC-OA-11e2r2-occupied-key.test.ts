/**
 * BE-11e-2 第 2 轮 P2-6（DEC-1016）：
 * ① 编制明细：键已被另一个请求占用时，范围外的真实行与陌生 ID 在 IDEMPOTENCY_CONFLICT 出口也必须同形（不能一个 404、一个 409）；
 *    合法行的同键异内容仍报 409。
 * ② 职位明细：直接改 / 删 / 重基线带过期 revision 时，范围外真实行与陌生 ID 同为 404（陌生 ID 不得先走到 409 版本冲突）。
 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld } from './AC-OA-11e-support.js';
import { BASE, bodyOf, expectError, only } from './AC-OA-head-support.js';

const testDb = useTestDb();

it('P2-6 键已被占用：范围外真实行与陌生 ID 的编制明细删除同为 404；合法行同键异内容仍 409', async () => {
  const w = await estWorld(testDb().db, 'e2r2-occupied-est');
  await w.capacity(w.a, 5);
  const row = await w.estAdd({ operation: 2, orgId: w.a, delta: -1 });
  const key = `e2r2-occupied-${randomUUID()}`;
  await w.capacity(w.b, 5);
  const other = await w.estAdd({ operation: 2, orgId: w.b, delta: -1 });
  const used = await w.estSend('DELETE', `/${other}`, undefined, undefined, key);
  expect(used.status, await used.clone().text()).toBe(200);
  // 合法行：同键异内容仍是 409
  await expectError(await w.estSend('DELETE', `/${row}`, undefined, undefined, key), 409, 'IDEMPOTENCY_CONFLICT');
  w.access.establishment = only(w.b);
  const real = await w.estSend('DELETE', `/${row}`, undefined, undefined, key);
  const stranger = await w.estSend('DELETE', `/${randomUUID()}`, undefined, undefined, key);
  await expectError(real, 404, 'NOT_FOUND');
  expect(stranger.status).toBe(real.status);
  expect(await bodyOf(stranger)).toEqual(await bodyOf(real));
});

it('P2-6 职位明细带过期 revision：范围外真实行与陌生 ID 同为 404', async () => {
  const w = await estWorld(testDb().db, 'e2r2-stale-position');
  const created = await w.call('POST', `${BASE}/${w.view.id}/position-items`, {
    ifMatch: (await w.stored(w.view.id))!.revision,
    body: { adjustType: 1, name: '合成职位', postId: w.post.id, orgId: w.a },
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const row = ((await created.json()) as { items: { id: string }[] }).items[0]!.id;
  const stale = (await w.stored(w.view.id))!.revision - 1;
  const patch = (id: string) =>
    w.call('PATCH', `${BASE}/${w.view.id}/position-items/${id}`, { ifMatch: stale, body: { name: '改名' } });
  // 对照：范围内的真实行带过期 revision 是 409 版本冲突
  await expectError(await patch(row), 409, 'REVISION_CONFLICT');
  w.access.position = only(w.b);
  const real = await patch(row);
  const stranger = await patch(randomUUID());
  await expectError(real, 404, 'NOT_FOUND');
  expect(stranger.status).toBe(real.status);
  expect(await bodyOf(stranger)).toEqual(await bodyOf(real));
});
