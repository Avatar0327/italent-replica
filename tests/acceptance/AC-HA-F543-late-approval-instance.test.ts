/**
 * F-543（DEC-962 U6、DEC-1027 A）：7.2.15 晚审批审批人排名按审批实例聚合（规格 35 F-416：明细一个实例一行，
 * 归属人 = 最后一个节点的审批人，排名合计 = 晚审批实例数）。
 * 末节点是会签、多人已同意时，实例只计给最后办理的一人（acted_at 最晚，同刻取 seq 最大）。
 * 期望值是手写的审批实例 ID，不拿实现的谓词当参照。
 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import {
  approvalWorld,
  transferScene,
  type ApprovalWorld,
  type InstanceView,
  type NodeInput,
} from './AC-APV-support.js';
import { processClient } from './AC-HA-13c-support.js';

const database = useTestDb();
const at = (date: string, time = '01:00') => `${date}T${time}:00.000Z`;
const WINDOW = 'asOf=2026-10-19&from=2026-10-01&to=2026-10-13&category=transfer';

const FIRST: NodeInput = {
  key: 'out_head',
  name: '调出负责人审批',
  approver: { type: 'department', value: 'latest_record_department_head' },
};
const JOINT: NodeInput = {
  key: 'joint',
  name: '调入部门会签',
  kind: 'countersign',
  approvers: [
    { type: 'department', value: 'record_department_head' },
    { type: 'department', value: 'record_department_hrbp' },
  ],
  transitionRule: { type: 'all' },
};

async function approveAt(w: ApprovalWorld, view: InstanceView, userId: string, iso: string) {
  w.setNow(iso);
  const task = view.tasks.filter((t) => t.assigneeUserId === userId && t.status === 'pending').at(-1);
  expect(task, `${userId} 的待办`).toBeDefined();
  return w.json<InstanceView>(await w.taskAction(userId, task!.id, 'approve', view.revision));
}

it('AC-HA-F543-01 7.2.15 按实例聚合：会签末节点甲 10:00、乙 10:05 同意只计乙；一单一行，合计 = 晚审批实例数', async () => {
  const w = await approvalWorld(database().db, 'f543-late-approval');
  w.setNow(at('2026-09-01'));
  const s = await transferScene(w);
  await w.publishedProcess({ nodes: [FIRST, JOINT] });
  const other = await w.person('调动员工二', s.from, { directManagerId: s.manager.employeeId });

  // 业务日期 10-06，发起 10-05（早于业务日期）、10-07 完成（晚于业务日期）→ 晚审批
  async function lateFlow(subject: { employeeId: string }, first: string, second: string) {
    w.setNow(at('2026-10-05'));
    const draft = await w.application(subject.employeeId, { departmentId: s.to }, { effectiveDate: '2026-10-06' });
    let view = await w.submit(draft);
    view = await approveAt(w, view, s.outHead.userId, at('2026-10-06'));
    view = await approveAt(w, view, first, at('2026-10-07', '10:00'));
    view = await approveAt(w, view, second, at('2026-10-07', '10:05'));
    expect(view.status).toBe('approved');
    return view.id;
  }
  // 实例一：调入负责人先（10:00）、HRBP 后（10:05）→ 计给 HRBP；实例二：HRBP 先、调入负责人后 → 计给调入负责人
  const one = await lateFlow(s.subject, s.inHead.userId, s.inHrbp.userId);
  const two = await lateFlow(other, s.inHrbp.userId, s.inHead.userId);

  w.setNow(at('2026-10-20'));
  const board = processClient(w.db, { tenant: w.tenant.id, user: w.hr.id }, { now: () => new Date(at('2026-10-20')) });
  // 数字 = 明细 = 晚审批实例数（不是 6 个已同意任务）
  await board.expectComponent('lateApprovalByApprover', { all: [one, two] }, WINDOW);
  await board.expectGroup('lateApprovalByApprover', { group: s.inHrbp.userId }, [one], WINDOW);
  await board.expectGroup('lateApprovalByApprover', { group: s.inHead.userId }, [two], WINDOW);
  await board.expectGroup('lateApprovalByApprover', { group: s.outHead.userId }, [], WINDOW);
  const ranking = (await board.component('lateApprovalByApprover', WINDOW)).groups;
  expect(ranking.reduce((sum, g) => sum + g.count, 0)).toBe(2);
  expect((await board.component('lateApprovalByCategory', WINDOW)).total).toBe(2);
});

/** 通用：调动场景 + 两节点（单人 → 会签），返回晚审批所需的辅助。 */
async function jointScene(label: string) {
  const w = await approvalWorld(database().db, label);
  w.setNow(at('2026-09-01'));
  const s = await transferScene(w);
  await w.publishedProcess({ nodes: [FIRST, JOINT] });
  const board = () =>
    processClient(w.db, { tenant: w.tenant.id, user: w.hr.id }, { now: () => new Date(at('2026-10-20')) });
  /** 业务日期 10-06，10-05 发起；各节点办理时间由调用方给定。 */
  async function submitted(subject: { employeeId: string }) {
    w.setNow(at('2026-10-05'));
    const draft = await w.application(subject.employeeId, { departmentId: s.to }, { effectiveDate: '2026-10-06' });
    return w.submit(draft);
  }
  return { w, s, board, submitted };
}

it('AC-HA-F543-02 末节点才算归属：前节点办理时间记得更晚（10:10），会签末节点 10:00 / 10:05 → 归末节点 10:05 的人', async () => {
  const { w, s, board, submitted } = await jointScene('f543-last-node');
  let view = await submitted(s.subject);
  view = await approveAt(w, view, s.outHead.userId, at('2026-10-07', '10:10'));
  view = await approveAt(w, view, s.inHead.userId, at('2026-10-07', '10:00'));
  view = await approveAt(w, view, s.inHrbp.userId, at('2026-10-07', '10:05'));
  expect(view.status).toBe('approved');

  const b = board();
  await b.expectGroup('lateApprovalByApprover', { group: s.inHrbp.userId }, [view.id], WINDOW);
  await b.expectGroup('lateApprovalByApprover', { group: s.inHead.userId }, [], WINDOW);
  await b.expectGroup('lateApprovalByApprover', { group: s.outHead.userId }, [], WINDOW);
  // 排名合计 = 7.2.14 晚审批实例数（一单一人）
  const ranking = (await b.component('lateApprovalByApprover', WINDOW)).groups;
  expect(ranking.reduce((sum, g) => sum + g.count, 0)).toBe(1);
  expect((await b.component('lateApprovalByCategory', WINDOW)).total).toBe(1);
});

it('AC-HA-F543-03 会签末节点两人同一时刻同意：不论谁先点，实例都归任务序号（seq）较大的审批人（HRBP 席位）', async () => {
  const { w, s, board, submitted } = await jointScene('f543-tie');
  const other = await w.person('调动员工二', s.from, { directManagerId: s.manager.employeeId });
  const same = at('2026-10-07', '10:00');
  // 实例一：负责人先点；实例二：HRBP 先点——办理时间相同，归属都不随点击先后变化
  let one = await submitted(s.subject);
  one = await approveAt(w, one, s.outHead.userId, at('2026-10-06'));
  one = await approveAt(w, one, s.inHead.userId, same);
  one = await approveAt(w, one, s.inHrbp.userId, same);
  let two = await submitted(other);
  two = await approveAt(w, two, s.outHead.userId, at('2026-10-06'));
  two = await approveAt(w, two, s.inHrbp.userId, same);
  two = await approveAt(w, two, s.inHead.userId, same);
  expect([one.status, two.status]).toEqual(['approved', 'approved']);

  const b = board();
  await b.expectGroup('lateApprovalByApprover', { group: s.inHrbp.userId }, [one.id, two.id], WINDOW);
  await b.expectGroup('lateApprovalByApprover', { group: s.inHead.userId }, [], WINDOW);
  const ranking = (await b.component('lateApprovalByApprover', WINDOW)).groups;
  expect(ranking.reduce((sum, g) => sum + g.count, 0)).toBe(2);
  expect((await b.component('lateApprovalByCategory', WINDOW)).total).toBe(2);
});

it('AC-HA-F543-04 驳回重提后只看最后一轮：第 1 轮的同意办理时间更晚也不抢归属', async () => {
  const { w, s, board, submitted } = await jointScene('f543-round');
  let view = await submitted(s.subject);
  // 第 1 轮：负责人 10-09 同意，调入负责人驳回
  view = await approveAt(w, view, s.outHead.userId, at('2026-10-09'));
  w.setNow(at('2026-10-09', '02:00'));
  const task = view.tasks.find((t) => t.assigneeUserId === s.inHead.userId && t.status === 'pending')!;
  view = await w.json<InstanceView>(
    await w.taskAction(s.inHead.userId, task.id, 'reject', view.revision, { comment: '退回' }),
  );
  expect(view.status).toBe('returned');
  const business = await w.business(view.businessId);
  const patched = await w.json<{ revision: number }>(
    await w.request(w.hr.id, 'PATCH', `/api/tenant/employment/businesses/${business.id}`, {
      ifMatch: business.revision,
      body: { fields: { place: '修改后地点' } },
    }),
  );
  await w.submitRaw({ id: business.id, revision: patched.revision });
  view = await w.detail(view.id);
  // 第 2 轮：办理时间都早于第 1 轮的同意（时钟回拨）；末节点会签 10:00 / 10:05
  view = await approveAt(w, view, s.outHead.userId, at('2026-10-07', '09:00'));
  view = await approveAt(w, view, s.inHead.userId, at('2026-10-07', '10:00'));
  view = await approveAt(w, view, s.inHrbp.userId, at('2026-10-07', '10:05'));
  expect(view.status).toBe('approved');

  const b = board();
  await b.expectGroup('lateApprovalByApprover', { group: s.inHrbp.userId }, [view.id], WINDOW);
  await b.expectGroup('lateApprovalByApprover', { group: s.outHead.userId }, [], WINDOW);
  expect((await b.component('lateApprovalByCategory', WINDOW)).total).toBe(1);
});
