/**
 * F-648 ② 审批任务快照先核办理人（DEC-1176）：任务动作路由在读业务快照 / 算字段权限之前必须先确认请求人就是任务办理人（DEC-063）。
 * 比较对象：非办理人调用 8 个任务动作入口时，是否读出了业务快照（ADAPTERS.<业务>.snapshot 被调用次数）、
 * 带 fields 时响应是否因调用人的对象写权限不同而不同（权限侧信道）；以及“任务不存在”与“任务存在但非办理人”的响应保持原有区分。
 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADAPTERS } from '../../apps/api/src/modules/approval/adapters.js';
import { flowWorld } from './AC-OA-approval-support.js';
import { bodyOf, expectError } from './AC-OA-head-support.js';

const testDb = useTestDb();
const APPROVAL = '/api/tenant/approval';

afterEach(() => vi.restoreAllMocks());

async function pendingTaskScene(label: string) {
  const w = await flowWorld(testDb().db, label);
  const { id } = await w.draft();
  await w.submitted(id);
  const view = await w.instance(id);
  const task = view.tasks.find((t) => t.status === 'pending')!;
  return { w, id, view, task };
}

describe('F-648 ② 非办理人不能让服务端读出审批任务的业务快照', () => {
  const ACTIONS: readonly { path: string; body: (userId: string) => Record<string, unknown> }[] = [
    { path: 'approve', body: () => ({ comment: '合成意见' }) },
    { path: 'disagree', body: () => ({ comment: '合成意见' }) },
    { path: 'reject', body: () => ({ comment: '合成意见' }) },
    { path: 'reject-previous', body: () => ({ comment: '合成意见' }) },
    { path: 'edit', body: () => ({ fields: { subject: '别人改' } }) },
    { path: 'add-sign', body: (userId) => ({ userIds: [userId], type: 'before' }) },
    { path: 'jump', body: () => ({ toNodeKey: 'n2' }) },
    { path: 'transfer', body: (userId) => ({ toUserId: userId }) },
  ];

  it.each(ACTIONS)('$path：非办理人 → 403 APPROVAL_NOT_ASSIGNEE，且没有读业务快照', async ({ path, body }) => {
    const { w, view, task } = await pendingTaskScene(`f648-${path}`);
    const snapshot = vi.spyOn(ADAPTERS.org_adjustment, 'snapshot');
    for (const stranger of [w.head.userId, w.hr.id]) {
      expect(task.assigneeUserId).not.toBe(stranger);
      const res = await w.call(
        'POST',
        `${APPROVAL}/tasks/${task.id}/${path}`,
        { ifMatch: view.revision, body: body(w.head.userId) },
        stranger,
      );
      await expectError(res, 403, 'FORBIDDEN', 'APPROVAL_NOT_ASSIGNEE');
    }
    expect(snapshot, '非办理人的请求不应读业务快照').not.toHaveBeenCalled();
  });

  it('带 fields 的越权请求：有写权 / 无写权两个账号的响应原文逐字相同（不泄露权限差异），也不读快照', async () => {
    const { w, view, task } = await pendingTaskScene('f648-fields');
    // 显式并排两个账号：负责人 head 有“主题”字段写权；HR 申请人被单独撤掉该字段写权（对象写权按用户区分）
    w.access.deniedFieldsByUser.set(w.hr.id, new Set(['subject']));
    const send = (user: string) =>
      w.call(
        'POST',
        `${APPROVAL}/tasks/${task.id}/approve`,
        { ifMatch: view.revision, body: { comment: '合成意见', fields: { subject: '别人改' } } },
        user,
      );
    // 夹具前提：差异确实存在——对任务办理人本人，无写权的账号会被字段权限拒绝，有写权的账号不会
    const assignee = task.assigneeUserId;
    w.access.deniedFieldsByUser.set(assignee, new Set(['subject']));
    const deniedAssignee = await send(assignee);
    expect(deniedAssignee.status, '前提：无写权的办理人带该字段会被拒').toBe(403);
    expect((await bodyOf(deniedAssignee)).error?.details?.reason).not.toBe('APPROVAL_NOT_ASSIGNEE');
    w.access.deniedFieldsByUser.delete(assignee);

    const snapshot = vi.spyOn(ADAPTERS.org_adjustment, 'snapshot');
    const writable = await send(w.head.userId);
    const readonly = await send(w.hr.id);
    const [writableText, readonlyText] = [await writable.text(), await readonly.text()];
    expect(writable.status).toBe(403);
    expect(readonly.status).toBe(403);
    expect(JSON.parse(writableText).error?.details?.reason).toBe('APPROVAL_NOT_ASSIGNEE');
    // 越权判据：响应原文（状态、错误码、details、文案）与调用人有无对象写权无关
    expect(writableText).toBe(readonlyText);
    expect(snapshot, '非办理人的请求不应读业务快照').not.toHaveBeenCalled();
  });

  it('对照：任务不存在仍是 404（与存在但非办理人的 403 原有区分不变，不新增存在性差异）', async () => {
    const { w, view } = await pendingTaskScene('f648-missing');
    const snapshot = vi.spyOn(ADAPTERS.org_adjustment, 'snapshot');
    const res = await w.call(
      'POST',
      `${APPROVAL}/tasks/${randomUUID()}/approve`,
      { ifMatch: view.revision, body: { comment: '合成意见' } },
      w.head.userId,
    );
    expect(res.status).toBe(404);
    expect(snapshot).not.toHaveBeenCalled();
  });

  it('对照：当前办理人照常办理（读快照、200），本改动不挡正常路径', async () => {
    const { w, id } = await pendingTaskScene('f648-assignee');
    const snapshot = vi.spyOn(ADAPTERS.org_adjustment, 'snapshot');
    await w.acted(id, w.hrbp, 'approve');
    expect(snapshot).toHaveBeenCalled();
  });
});
