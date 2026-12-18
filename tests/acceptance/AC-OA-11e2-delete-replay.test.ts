/**
 * BE-11e-2 P2-6：路由 27（删编制明细）同键重放——首次成功后行已不在，重放不得因“行不存在”变成 404，
 * 而是按回执里的行复核当前授权：授权仍在回放首次回执，撤权后 403；陌生 ID 与范围外真实行仍同一 404。
 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld } from './AC-OA-11e-support.js';
import { bodyOf, expectError, only } from './AC-OA-head-support.js';

const testDb = useTestDb();

async function deleted(label: string) {
  const w = await estWorld(testDb().db, label);
  await w.capacity(w.a, 5);
  const row = await w.estAdd({ operation: 2, orgId: w.a, delta: -1 });
  const ifMatch = (await w.stored(w.view.id))!.revision;
  const send = () => w.estSend('DELETE', `/${row}`, undefined, ifMatch, `${label}-key`);
  const first = await send();
  expect(first.status, await first.clone().text()).toBe(200);
  return { w, row, send, first };
}

it('P2-6 删除成功后同键重放：回放首次回执（200），不是 404', async () => {
  const { send, first } = await deleted('e2-del-replay-ok');
  const replay = await send();
  expect(replay.status, await replay.clone().text()).toBe(200);
  expect(await replay.json()).toEqual(await first.json());
});

it('P2-6 删除成功后撤销编制写权再重放 → 403，不回放旧回执', async () => {
  const { w, send } = await deleted('e2-del-replay-revoked');
  w.access.deniedFields.add('localCapacity');
  await expectError(await send(), 403, 'FORBIDDEN');
});

it('P2-6 对照：范围外的真实行与陌生 ID 的首次删除，响应同形（404）', async () => {
  const hidden = await estWorld(testDb().db, 'e2-del-hidden');
  await hidden.capacity(hidden.a, 5);
  const row = await hidden.estAdd({ operation: 2, orgId: hidden.a, delta: -1 });
  hidden.access.establishment = only(hidden.b);
  const real = await hidden.estSend('DELETE', `/${row}`, undefined, undefined, 'e2-del-hidden-key');
  const stranger = await hidden.estSend('DELETE', `/${randomUUID()}`, undefined, undefined, 'e2-del-stranger-key');
  await expectError(real, 404, 'NOT_FOUND');
  expect(await bodyOf(real)).toEqual(await bodyOf(stranger));
});
