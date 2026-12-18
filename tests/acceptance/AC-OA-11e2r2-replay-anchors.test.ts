/**
 * BE-11e-2 第 2 轮 P2-2（DEC-1150 ⑥）：提交与审批编辑的同键重放，按“首次实际判过的锚点与写字段”复核当前权限，
 * 不用现存行或当前组织树重新解析：行改绑、行删除、级联删除、审批编辑改上级后，撤掉首次那一侧的范围，重放都不得回放旧回执。
 * 对照：权限保留时重放仍返回首次回执。
 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld } from './AC-OA-11e-support.js';
import { BASE, expectError, only } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { oaNodes } from './AC-OA-approval-support.js';

const testDb = useTestDb();
const EST_FIELDS = ['delta', 'orgId', 'operation', 'targetOrgId'].map((name) => `establishmentItems.${name}`);
const TASKS = '/api/tenant/approval';

/** 两个有编制的组织 a / b，一行在 a 上的“调整”编制；提交（原键）成功后由审批人驳回，申请人可以再改。 */
async function rejected(label: string) {
  const w = await estWorld(testDb().db, label);
  await w.capacity(w.a, 5);
  await w.capacity(w.b, 5);
  const row = await w.estAdd({ operation: 2, orgId: w.a, delta: 1 });
  const ifMatch = (await w.stored(w.view.id))!.revision;
  const send = () =>
    w.call('POST', `${BASE}/${w.view.id}/submit`, { ifMatch, body: {}, idempotencyKey: `${label}-key` });
  const first = await send();
  expect(first.status, await first.clone().text()).toBe(200);
  expect((await w.act(w.view.id, w.hrbp, 'reject')).status).toBe(200);
  return { w, row, send, first };
}

it('P2-2 行改绑 a→b 后只撤旧侧 a 的编制范围：原键重放 → 404，不因行 ID 仍存在而跳过原 a', async () => {
  const { w, row, send } = await rejected('e2r2-anchor-rebind');
  const moved = await w.estSend('PATCH', `/${row}`, { orgId: w.b });
  expect(moved.status, await moved.clone().text()).toBe(200);
  w.access.establishment = only(w.b);
  await expectError(await send(), 404, 'NOT_FOUND');
});

it('P2-2 对照：行改绑 a→b、两侧范围都保留 → 原键重放仍回放首次回执', async () => {
  const { w, row, send, first } = await rejected('e2r2-anchor-rebind-kept');
  const moved = await w.estSend('PATCH', `/${row}`, { orgId: w.b });
  expect(moved.status, await moved.clone().text()).toBe(200);
  const replay = await send();
  expect(replay.status, await replay.clone().text()).toBe(200);
  expect(await replay.json()).toEqual(await first.json());
});

it('P2-2 行删除后只撤 a 的编制范围：原键重放 → 404，不用 reached 跳过历史范围复核', async () => {
  const { w, row, send } = await rejected('e2r2-anchor-deleted');
  const removed = await w.estSend('DELETE', `/${row}`);
  expect(removed.status, await removed.clone().text()).toBe(200);
  w.access.establishment = only(w.b);
  await expectError(await send(), 404, 'NOT_FOUND');
});

it('P2-2 对照：行删除后范围保留 → 原键重放仍回放首次回执', async () => {
  const { w, row, send, first } = await rejected('e2r2-anchor-deleted-kept');
  const removed = await w.estSend('DELETE', `/${row}`);
  expect(removed.status, await removed.clone().text()).toBe(200);
  const replay = await send();
  expect(replay.status, await replay.clone().text()).toBe(200);
  expect(await replay.json()).toEqual(await first.json());
});

/** 同单新增组织（上级 a）+ 一行新建编制；原键提交成功 → 驳回；先撤权 / 撤范围，再删组织行（DEC-1150 的顺序）。 */
async function cascadedAfterRevoke(label: string, revoke: (w: Awaited<ReturnType<typeof estWorld>>) => void) {
  const w = await estWorld(testDb().db, label);
  const orgItemId = (await w.item(w.view.id, newOrg(w.a, { code: `AN-${randomUUID()}` }))).items[0]!.id;
  await w.estAdd({ operation: 1, orgItemId, delta: 3 });
  const ifMatch = (await w.stored(w.view.id))!.revision;
  const send = () =>
    w.call('POST', `${BASE}/${w.view.id}/submit`, { ifMatch, body: {}, idempotencyKey: `${label}-key` });
  const first = await send();
  expect(first.status, await first.clone().text()).toBe(200);
  expect((await w.act(w.view.id, w.hrbp, 'reject')).status).toBe(200);
  revoke(w);
  for (const field of EST_FIELDS) w.access.hiddenFields.add(field);
  const deleted = await w.deleteItem(w.view.id, orgItemId);
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  expect(await w.estRows()).toEqual([]);
  return { w, send, first };
}

it('P2-2 先撤编制范围（只留 b）再级联删除编制行：原键重放 → 404，锚点取首次判过的 a', async () => {
  const { w, send } = await cascadedAfterRevoke('e2r2-anchor-cascade', (x) => {
    x.access.establishment = only(x.b);
  });
  expect(w.access.establishment).toBeDefined();
  await expectError(await send(), 404, 'NOT_FOUND');
});

it('P2-2 对照：先撤编制写权再级联删除（权限保留的范围不动）→ 原键重放 403；范围保留时回放首次回执', async () => {
  const denied = await cascadedAfterRevoke('e2r2-anchor-cascade-write', (x) =>
    x.access.deniedFields.add('localCapacity'),
  );
  await expectError(await denied.send(), 403, 'FORBIDDEN');
  const kept = await cascadedAfterRevoke('e2r2-anchor-cascade-kept', () => undefined);
  const replay = await kept.send();
  expect(replay.status, await replay.clone().text()).toBe(200);
  expect(await replay.json()).toEqual(await kept.first.json());
});

/** 审批中心：新增组织（上级 a）+ 锚在它上面的新职位；审批人把上级改到 b 并改职位名称；同键重放。 */
async function editedWorld(label: string) {
  const nodes = oaNodes([{ editableFields: ['orgItems.parentOrgId', 'positionItems.name'] }]);
  const w = await estWorld(testDb().db, label, {}, { nodes });
  const orgItemId = (await w.item(w.view.id, newOrg(w.a, { code: `AE-${randomUUID()}` }))).items[0]!.id;
  const made = await w.call('POST', `${BASE}/${w.view.id}/position-items`, {
    ifMatch: (await w.stored(w.view.id))!.revision,
    body: { adjustType: 1, name: '合成职位', postId: w.post.id, orgItemId },
  });
  expect(made.status, await made.clone().text()).toBe(201);
  const positionId = ((await made.json()) as { items: { id: string }[] }).items[0]!.id;
  await w.submitted(w.view.id);
  const view = await w.instance(w.view.id);
  const task = view.tasks.find((t) => t.status === 'pending' && t.assigneeUserId === w.hrbp.userId)!;
  const fields = {
    'orgItems.parentOrgId': [{ itemId: orgItemId, value: w.b }],
    'positionItems.name': [{ itemId: positionId, value: '改名后的职位' }],
  };
  const request = { ifMatch: view.revision, body: { fields }, idempotencyKey: randomUUID() };
  const send = () => w.call('POST', `${TASKS}/tasks/${task.id}/edit`, request, w.hrbp.userId);
  return { w, send };
}

it('P2-2 审批编辑把新增组织上级 a→b 并改职位名称，之后只撤 a 的职位范围：同键重放被拒，不让新旧两侧都落到 b', async () => {
  const { w, send } = await editedWorld('e2r2-anchor-edit');
  const first = await send();
  expect(first.status, await first.clone().text()).toBe(200);
  w.access.position = only(w.b);
  const replay = await send();
  expect(replay.status, await replay.clone().text()).not.toBe(200);
});

it('P2-2 对照：审批编辑的权限与范围都保留 → 同键重放仍返回首次结果', async () => {
  const { send } = await editedWorld('e2r2-anchor-edit-kept');
  const first = await send();
  expect(first.status, await first.clone().text()).toBe(200);
  const replay = await send();
  expect(replay.status, await replay.clone().text()).toBe(200);
});
