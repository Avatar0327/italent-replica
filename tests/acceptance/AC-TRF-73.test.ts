import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { operatorScene, ruleFailure } from './AC-TRF-73-support.js';
import { errorCode } from './support/tenant-api.js';

const database = useTestDb();
const SCOPE = 'LINKED_RECORD_OUT_OF_SCOPE';
const FIELD = 'REBUILD_FIELD_WRITE_DENIED';

describe.each([false, true])('AC-TRF-73 编辑并同意=%s', (edit) => {
  const request = edit ? { fields: { remarks: '节点填写' } } : {};

  it.each([
    ['甲：写前范围外', SCOPE, 'before'],
    ['甲：写后范围外', SCOPE, 'after'],
    ['乙：工作地无写权', FIELD, 'field'],
  ])('%s：审批完成，重建零写入', async (_label, code, denial) => {
    const x = await operatorScene(database().db, 'f036-approval-refused');
    x.restrict(denial === 'before' ? [x.to] : denial === 'after' ? [x.from] : [x.from, x.to], {
      writePlace: denial !== 'field',
      // 只授权旧部门，避免“员工当前范围内”本身覆盖写后部门。
      currentEmployment: denial !== 'after',
    });
    const response = await x.approve(request);
    expect.soft(response.status, await response.clone().text()).toBe(200);
    if (response.ok) x.expectApproved((await response.json()) as InstanceView);
    x.expectApproved(await x.instance());
    expect.soft(await x.business()).toMatchObject({
      status: 'approved',
      record: null,
      fields: { remarks: edit ? '节点填写' : '原备注' },
      activation: { status: 'failed', failureCount: 1, failureReason: 'RULE_REJECTED' },
    });
    const after = await x.state();
    expect.soft(after.timeline).toEqual(x.before.timeline);
    expect.soft(after.commands).toEqual(x.before.commands);
    const payloads = x.before.payloads.filter(({ id }) => id === x.application.id);
    expect
      .soft(after.payloads)
      .toEqual(
        edit
          ? [
              ...x.before.payloads,
              { id: x.application.id, version: payloads.at(-1)!.version + 1, date: x.planned },
            ].sort((a, b) => a.id.localeCompare(b.id) || a.version - b.version)
          : x.before.payloads,
      );
    expect.soft(after.origins).toEqual(
      edit
        ? [
            ...x.before.origins,
            {
              id: x.application.id,
              field: 'preset:remarks',
              kind: 'approval-edit',
              source: null,
              value: '节点填写',
            },
          ]
        : x.before.origins,
    );
    expect.soft(await x.audits()).toEqual([]);
    expect(await x.failures()).toEqual([ruleFailure(code)]);
  });

  it('丙：范围和字段权覆盖目标，照常重建', async () => {
    const x = await operatorScene(database().db, 'f036-approval-rebuild');
    x.restrict([x.from, x.to]);
    x.expectApproved(await x.w.json<InstanceView>(await x.approve(request)));
    await x.expectRebuilt();
    expect((await x.business()).fields.remarks).toBe(edit ? '节点填写' : '原备注');
    expect(await x.failures()).toEqual([]);
  });
});

it('AC-TRF-73 非迟到的普通同意：空任职范围仍按审批基线落地', async () => {
  const x = await operatorScene(database().db, 'f036-on-time-approval', false);
  x.restrict([], { writePlace: false });
  x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
  expect(await x.business()).toMatchObject({
    status: 'effective',
    record: { effectiveDate: x.planned, fields: { departmentId: x.to, remarks: '原备注' } },
  });
  const after = await x.state();
  expect(after.timeline).toEqual([...x.before.timeline, { id: x.application.id, date: x.planned, order: 0 }]);
  expect(after.commands.filter(({ trigger }) => trigger === 'late-execution')).toEqual([]);
  expect(await x.failures()).toEqual([]);
});

it('AC-TRF-73 非办理人 403，待办和申请未推进', async () => {
  const x = await operatorScene(database().db, 'f036-other-approver');
  const response = await x.approve({}, x.w.exceptionAdmin);
  expect.soft(response.status).toBe(403);
  if (!response.ok) expect.soft(await errorCode(response)).toBe('FORBIDDEN');
  expect(await x.instance()).toMatchObject({
    status: 'running',
    tasks: expect.arrayContaining([expect.objectContaining({ id: x.task.id, status: 'pending' })]),
  });
  expect((await x.business()).status).toBe('in_review');
  expect(await x.state()).toEqual(x.before);
  expect(await x.failures()).toEqual([]);
});

it('AC-TRF-73 仅有范围的 HR 重试仍失败，补足字段写权后重新提交成功', async () => {
  const x = await operatorScene(database().db, 'f036-hr-retry');
  x.restrict([x.from, x.to], { writePlace: false });
  x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
  await expect(x.w.json(await x.retry())).resolves.toMatchObject({
    status: 'approved',
    activation: { status: 'failed', failureCount: 2, failureReason: 'RULE_REJECTED' },
  });
  expect(await x.failures()).toEqual([ruleFailure(FIELD), ruleFailure(FIELD, 'retry')]);
  expect(await x.state()).toEqual(x.before);
  expect(await x.audits()).toEqual([]);
  x.restrict([x.from, x.to]);
  await expect(x.w.json(await x.retry())).resolves.toMatchObject({ status: 'effective' });
  await x.expectRebuilt();
});
