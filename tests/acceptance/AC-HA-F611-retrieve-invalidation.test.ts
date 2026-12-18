import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { processClient, type ProcessClient } from './AC-HA-13c-support.js';
import type { ApprovalWorld, InstanceView, TaskView } from './AC-APV-support.js';
import { approveTo, otherwise, publishRouted, routeScene, when } from './AC-APV-F478-support.js';

const database = useTestDb();
const WINDOW = 'asOf=2026-10-19&from=2026-10-01&to=2026-10-13&category=transfer';
const at = (day: number, hour = '01') => `2026-10-${String(day).padStart(2, '0')}T${hour}:00:00.000Z`;

function boardFor(w: ApprovalWorld) {
  return processClient(w.db, { tenant: w.tenant.id, user: w.hr.id }, { now: () => new Date(at(19)) });
}

async function start(w: ApprovalWorld, employeeId: string, departmentId: string) {
  w.setNow(at(5));
  return w.submit(await w.application(employeeId, { departmentId }, { effectiveDate: '2026-10-08' }));
}

function findTask(view: InstanceView, node: string, status: string, actor?: string) {
  const task = view.tasks.find(
    (item) => item.nodeKey === node && item.status === status && (actor === undefined || item.assigneeUserId === actor),
  );
  expect(task, `${node}/${status} 的任务`).toBeDefined();
  return task!;
}

async function approve(w: ApprovalWorld, view: InstanceView, task: TaskView, time: string, fields?: object) {
  w.setNow(time);
  return w.json<InstanceView>(
    await w.taskAction(task.assigneeUserId, task.id, 'approve', view.revision, { comment: '同意', fields }),
  );
}

async function retrieve(w: ApprovalWorld, view: InstanceView, original: TaskView, time: string) {
  w.setNow(time);
  const next = await w.json<InstanceView>(
    await w.request(original.assigneeUserId, 'POST', `/api/tenant/approval/tasks/${original.id}/retrieve`, {
      ifMatch: view.revision,
      body: {},
    }),
  );
  expect(next.tasks).toContainEqual(expect.objectContaining({ id: original.id, status: 'approved' }));
  expect(next.tasks).toContainEqual(expect.objectContaining({ origin: 'retrieve', parentTaskId: original.id }));
  return next;
}

async function expectApprovedCount(board: ProcessClient, view: InstanceView, stage: string, count: number) {
  const items = await board.detail('inFlightList', WINDOW);
  expect(items.map((item) => item.id)).toEqual([view.id]);
  expect.soft(items[0]?.approvedCount, `7.2.05 ${stage}的 approvedCount`).toBe(count);
}

type GroupExpectations = Readonly<Record<string, readonly [count: number, averageDays: number]>>;

async function expectTiming(
  board: ProcessClient,
  view: InstanceView,
  tasks: readonly (readonly [task: TaskView, days: number])[],
  nodes: GroupExpectations,
  approvers: GroupExpectations,
) {
  expect(view.status).toBe('approved');
  const { components } = await board.overview(WINDOW);
  const checks = [
    { code: 'taskDurationByNode', no: '7.2.08', groups: nodes, groupOf: (task: TaskView) => task.nodeName },
    {
      code: 'taskDurationByApprover',
      no: '7.2.09',
      groups: approvers,
      groupOf: (task: TaskView) => task.assigneeUserId,
    },
  ] as const;
  for (const { code, no, groups, groupOf } of checks) {
    const component = components.find((row) => row.code === code)!;
    const items = await board.detail(code, WINDOW);
    expect.soft(component.total, `${no} 时效任务数`).toBe(tasks.length);
    expect
      .soft(Object.fromEntries(component.groups.map((g) => [g.key, [g.count, g.average]])), `${no} 分组计数和平均天数`)
      .toEqual(groups);
    expect.soft(items, `${no} 明细只含有效任务及其耗时`).toHaveLength(tasks.length);
    for (const [task, value] of tasks) {
      expect
        .soft(items, `${no} 有效任务 ${task.nodeKey} 的明细`)
        .toContainEqual(expect.objectContaining({ id: task.id, instanceId: view.id, group: groupOf(task), value }));
    }
  }
}

it('AC-HA-F611-01 撤回后改走提前结束分支，原同意及旧分支自动同意不计入', async () => {
  const s = await routeScene(database().db, 'f611-retrieve-early-end');
  const { w, people, depts } = s;
  const board = boardFor(w);
  const nodes = s.nodes({
    n2: { formFields: ['departmentId'], editableFields: ['departmentId'], editMode: 'with_approve' },
    n3: {
      approver: { type: 'specified', value: people.n1.userId },
      historySameAssigneeSkip: true,
      historySameAssigneeResult: 'approve',
    },
  });
  await publishRouted(w, nodes, { n2: [approveTo(when(1, 'eq', depts.d1, 'END'), otherwise('n3'))] });
  const subject = await w.person('调动员工', s.home);
  let view = await start(w, subject.employeeId, depts.d2);
  const first = findTask(view, 'n1', 'pending');
  view = await approve(w, view, first, at(5, '07'));
  const second = findTask(view, 'n2', 'pending');
  view = await approve(w, view, second, at(5, '19'));
  expect(findTask(view, 'n3', 'approved').origin).toBe('history_skip');
  expect(view.currentNodeKey).toBe('n4');
  await expectApprovedCount(board, view, '撤回前', 3);

  view = await retrieve(w, view, second, at(6));
  expect(findTask(view, 'n3', 'approved').origin).toBe('history_skip');
  await expectApprovedCount(board, view, '撤回后', 1);
  const reopened = findTask(view, 'n2', 'pending');
  view = await approve(w, view, reopened, at(7), { departmentId: depts.d1 });
  await expectTiming(
    board,
    view,
    [
      [first, 0.25],
      [reopened, 1],
    ],
    { [first.nodeName]: [1, 0.25], [reopened.nodeName]: [1, 1] },
    { [people.n1.userId]: [1, 0.25], [people.n2.userId]: [1, 1] },
  );
});

it('AC-HA-F611-02 末节点会签撤回后转交，保留有效会签票并排除撤回的同意', async () => {
  const s = await routeScene(database().db, 'f611-retrieve-joint-transfer');
  const { w, home, people, depts } = s;
  const board = boardFor(w);
  const nodes = s.nodes({
    n2: {
      approver: undefined,
      kind: 'countersign',
      approvers: [
        { type: 'specified', value: people.n2.userId },
        { type: 'specified', value: people.n3.userId },
      ],
      transitionRule: { type: 'all' },
      actions: { retrieve: true, transfer: true },
    },
  });
  await publishRouted(w, nodes.slice(0, 2), {});
  const subject = await w.person('调动员工', home);
  let view = await start(w, subject.employeeId, depts.d1);
  const first = findTask(view, 'n1', 'pending');
  view = await approve(w, view, first, at(6));
  const original = findTask(view, 'n2', 'pending', people.n2.userId);
  view = await approve(w, view, original, at(6, '13'));
  await expectApprovedCount(board, view, '会签撤回前', 2);

  view = await retrieve(w, view, original, at(6, '19'));
  const reopened = findTask(view, 'n2', 'pending', people.n2.userId);
  w.setNow(at(7));
  view = await w.json<InstanceView>(
    await w.taskAction(people.n2.userId, reopened.id, 'transfer', view.revision, { toUserId: people.n4.userId }),
  );
  await expectApprovedCount(board, view, '会签撤回转交后', 1);
  const received = findTask(view, 'n2', 'pending', people.n4.userId);
  view = await approve(w, view, received, at(7, '07'));
  await expectApprovedCount(board, view, '接手人同意后', 2);
  const other = findTask(view, 'n2', 'pending', people.n3.userId);
  view = await approve(w, view, other, at(7, '13'));
  await expectTiming(
    board,
    view,
    [
      [first, 1],
      [received, 0.25],
      [other, 1.5],
    ],
    { [first.nodeName]: [1, 1], [received.nodeName]: [2, 0.88] },
    { [people.n1.userId]: [1, 1], [people.n4.userId]: [1, 0.25], [people.n3.userId]: [1, 1.5] },
  );
});

it('AC-HA-F611-03 普通实例未经回查，两次同意与耗时照常计入', async () => {
  const s = await routeScene(database().db, 'f611-no-retrieve');
  const { w, home, people, depts } = s;
  const board = boardFor(w);
  await publishRouted(w, s.nodes().slice(0, 2), {});
  const subject = await w.person('调动员工', home);
  let view = await start(w, subject.employeeId, depts.d1);
  await expectApprovedCount(board, view, '普通实例刚发起时', 0);
  const first = findTask(view, 'n1', 'pending');
  view = await approve(w, view, first, at(5, '13'));
  await expectApprovedCount(board, view, '普通实例第一节点同意后', 1);
  const second = findTask(view, 'n2', 'pending');
  view = await approve(w, view, second, at(6, '13'));
  await expectTiming(
    board,
    view,
    [
      [first, 0.5],
      [second, 1],
    ],
    { [first.nodeName]: [1, 0.5], [second.nodeName]: [1, 1] },
    { [people.n1.userId]: [1, 0.5], [people.n2.userId]: [1, 1] },
  );
});

it('AC-HA-F611-04 驳回重提只统计当前轮的同意', async () => {
  const s = await routeScene(database().db, 'f611-current-round');
  const { w, home, people, depts } = s;
  const board = boardFor(w);
  await publishRouted(w, s.nodes().slice(0, 2), {});
  const subject = await w.person('调动员工', home);
  let view = await start(w, subject.employeeId, depts.d1);
  const previous = findTask(view, 'n1', 'pending');
  view = await approve(w, view, previous, at(5, '13'));
  const rejecting = findTask(view, 'n2', 'pending');
  w.setNow(at(6));
  view = await w.json<InstanceView>(
    await w.taskAction(rejecting.assigneeUserId, rejecting.id, 'reject', view.revision, { comment: '退回' }),
  );
  const business = await w.business(view.businessId);
  const patched = await w.json<{ revision: number }>(
    await w.request(w.hr.id, 'PATCH', `/api/tenant/employment/businesses/${business.id}`, {
      ifMatch: business.revision,
      body: { fields: { place: '修改后地点' } },
    }),
  );
  await w.json(await w.submitRaw({ id: business.id, revision: patched.revision }));
  view = await w.detail(view.id);
  expect(findTask(view, 'n1', 'approved').id).toBe(previous.id);
  await expectApprovedCount(board, view, '重提后', 0);
  const first = findTask(view, 'n1', 'pending');
  view = await approve(w, view, first, at(7));
  const second = findTask(view, 'n2', 'pending');
  view = await approve(w, view, second, at(7, '13'));
  await expectTiming(
    board,
    view,
    [
      [first, 1],
      [second, 0.5],
    ],
    { [first.nodeName]: [1, 1], [second.nodeName]: [1, 0.5] },
    { [people.n1.userId]: [1, 1], [people.n2.userId]: [1, 0.5] },
  );
});
