/**
 * BE-11e-2 第 3 轮 P2-1（DEC-1204 ⓐ、DEC-1150 ⑥）：复制职位首次授权实际判过的写字段（含从来源职位复制来的字段）
 * 随回执保存；提交与审批编辑的同键重放按保存的依据用现权复核，不按当前来源版本重算。
 * 反例：首次之后来源职位清空了某个被复制的字段，再撤这个字段的写权 → 重放必须拒绝；对照：保留写权 → 重放 200。
 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { createJobObject } from '../../apps/api/src/modules/job/write-service.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { estWorld } from './AC-OA-11e-support.js';
import { BASE } from './AC-OA-head-support.js';

const testDb = useTestDb();
const TASKS = '/api/tenant/approval';

/** 来源职位带工作地点；单上一行复制到 b。 */
async function copyWorld(label: string, nodes?: ReturnType<typeof oaNodes>) {
  const w = await estWorld(testDb().db, label, {}, nodes ? { nodes } : {});
  const source = await w.inTenant((tx) =>
    createJobObject(tx, w.jobContext(), 'positions', {
      name: '复制来源职位',
      orgId: w.a,
      postId: w.post.id,
      workLocation: '合成工作地点',
      startDate: '2020-01-01',
    } as never),
  );
  const made = await w.call('POST', `${BASE}/${w.view.id}/position-items`, {
    ifMatch: (await w.stored(w.view.id))!.revision,
    body: { adjustType: 4, sourcePositionId: source.id, orgId: w.b },
  });
  expect(made.status, await made.clone().text()).toBe(201);
  const rowId = ((await made.json()) as { items: { id: string }[] }).items[0]!.id;
  /** 首次之后来源职位出新版本，把被复制的工作地点清空。 */
  const clearSource = async () => {
    await w.editPosition(source.id, { workLocation: null });
  };
  return { w, rowId, clearSource };
}

async function submitReplay(label: string, revoke: boolean) {
  const { w, clearSource } = await copyWorld(label);
  const ifMatch = (await w.stored(w.view.id))!.revision;
  const key = `${label}-${randomUUID()}`;
  const send = () => w.call('POST', `${BASE}/${w.view.id}/submit`, { ifMatch, body: {}, idempotencyKey: key });
  const first = await send();
  expect(first.status, await first.clone().text()).toBe(200);
  await clearSource();
  if (revoke) w.access.deniedFields.add('workLocation');
  const replay = await send();
  return { first, replay };
}

it('P2-1 提交：来源清空工作地点后撤该字段写权 → 原键重放 403，不按当前来源版本放行', async () => {
  const { replay } = await submitReplay('e2r3-copy-submit', true);
  expect(replay.status, await replay.clone().text()).toBe(403);
  expect(((await replay.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
});

it('P2-1 对照：来源清空但写权保留 → 原键重放 200 并回放首次回执', async () => {
  const { first, replay } = await submitReplay('e2r3-copy-submit-kept', false);
  expect(replay.status, await replay.clone().text()).toBe(200);
  expect(await replay.json()).toEqual(await first.json());
});

async function editReplay(label: string, revoke: boolean) {
  const nodes = oaNodes([{ editableFields: ['positionItems.name'] }]);
  const { w, rowId, clearSource } = await copyWorld(label, nodes);
  await w.submitted(w.view.id);
  const view = await w.instance(w.view.id);
  const task = view.tasks.find((t) => t.status === 'pending' && t.assigneeUserId === w.hrbp.userId)!;
  const request = {
    ifMatch: view.revision,
    body: { fields: { 'positionItems.name': [{ itemId: rowId, value: '审批改名' }] } },
    idempotencyKey: randomUUID(),
  };
  const send = () => w.call('POST', `${TASKS}/tasks/${task.id}/edit`, request, w.hrbp.userId);
  const first = await send();
  expect(first.status, await first.clone().text()).toBe(200);
  await clearSource();
  if (revoke) w.access.deniedFields.add('workLocation');
  return { first, replay: await send() };
}

it('P2-1 审批编辑：来源清空工作地点后撤该字段写权 → 同键重放 403', async () => {
  const { replay } = await editReplay('e2r3-copy-edit', true);
  expect(replay.status, await replay.clone().text()).toBe(403);
});

it('P2-1 对照：审批编辑写权保留 → 同键重放 200', async () => {
  const { first, replay } = await editReplay('e2r3-copy-edit-kept', false);
  expect(replay.status, await replay.clone().text()).toBe(200);
  expect(await replay.json()).toEqual(await first.json());
});
