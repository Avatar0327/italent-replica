import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { operatorScene } from './AC-TRF-73-support.js';

const database = useTestDb();

it('AC-ORG-44 受限 HR 首次重试重算每条目标并审计，缩到调入部门后同键重放无新增写入', async () => {
  const x = await operatorScene(database().db, 'f036-hr-replay');
  x.restrict([x.to]);
  x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
  const { revision } = await x.business();
  const key = randomUUID();
  // 首次仅有调入部门和该员工的可见范围，调出部门的 O 不具备直接编辑范围。
  x.restrict([x.to], { includeEmployee: true });
  const first = await x.w.json(await x.retry(revision, key));
  expect(first).toMatchObject({ status: 'effective' });
  await x.expectRebuilt();
  const audits = x.targetIds.toSorted().map((id) => ({ id, action: 'employment.org-adjustment.rebased' }));
  expect(await x.audits()).toEqual(audits);
  const after = await x.state();
  const attempts = await x.failures();

  // 调出部门的 O 仍可按员工当前任职部门查看，重放只需要联动可见，无需直接编辑 O 的范围。
  x.restrict([x.to]);
  expect(await x.w.json(await x.retry(revision, key))).toEqual(first);
  expect(await x.state()).toEqual(after);
  expect(await x.audits()).toEqual(audits);
  expect(await x.failures()).toEqual(attempts);
});
