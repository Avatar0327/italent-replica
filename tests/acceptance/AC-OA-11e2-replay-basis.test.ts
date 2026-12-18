/**
 * BE-11e-2 ⑥（DEC-1144 / DEC-1150）：路由 10 同键重放按“首次提交时授权过的行”复核当前权限，而不只看现存行——
 * 提交 → 驳回 → 撤销编制写权 → 删组织行（隐藏的编制行级联删除）→ 原键重放，不得回放旧回执。
 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld } from './AC-OA-11e-support.js';
import { BASE, expectError } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';

const testDb = useTestDb();
const EST_FIELDS = ['delta', 'orgId', 'operation', 'targetOrgId'].map((name) => `establishmentItems.${name}`);

/**
 * 同单新增组织带一行新建编制 → 原键提交成功 → 审批人驳回 → 先撤权（DEC-1150 的顺序：撤权在删除之前）→ 删掉该组织行
 * （编制分区被遮蔽，编制行随之级联删除）。
 */
async function cascaded(label: string, revoke?: (w: Awaited<ReturnType<typeof estWorld>>) => void) {
  const w = await estWorld(testDb().db, label);
  const orgItemId = (await w.item(w.view.id, newOrg(w.a, { code: `RB-${randomUUID()}` }))).items[0]!.id;
  await w.estAdd({ operation: 1, orgItemId, delta: 3 });
  const ifMatch = (await w.stored(w.view.id))!.revision;
  const send = () =>
    w.call('POST', `${BASE}/${w.view.id}/submit`, { ifMatch, body: {}, idempotencyKey: `${label}-key` });
  const first = await send();
  expect(first.status, await first.clone().text()).toBe(200);
  expect((await w.act(w.view.id, w.hrbp, 'reject')).status).toBe(200);
  revoke?.(w);
  for (const field of EST_FIELDS) w.access.hiddenFields.add(field);
  const deleted = await w.deleteItem(w.view.id, orgItemId);
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  expect(await w.estRows()).toEqual([]);
  return { w, send, first };
}

it('⑥ 先撤编制写权、再级联删除编制行：原键重放 → 403，不回放旧回执', async () => {
  const { send } = await cascaded('e2-replay-revoked', (x) => x.access.deniedFields.add('localCapacity'));
  await expectError(await send(), 403, 'FORBIDDEN');
});

it('⑥ 对照：写权未撤销时原键重放仍回放首次回执', async () => {
  const { send, first } = await cascaded('e2-replay-kept');
  const replay = await send();
  expect(replay.status, await replay.clone().text()).toBe(200);
  expect(await replay.json()).toEqual(await first.json());
});
