/**
 * AC-TRF-68（F-036 S5′，DEC-1016 / DEC-178）：迟到落地的向后更新候选对操作人不可见、或没有字段写权时整单拒绝，
 * 零写入；外部措辞与组织调整目标一致（同一 `requireRebuildScope`），不泄露候选是谁、什么状态。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { operatorScene, ruleFailure } from './AC-TRF-73-support.js';

const database = useTestDb();
const SCOPE = 'LINKED_RECORD_OUT_OF_SCOPE';
const FIELD = 'REBUILD_FIELD_WRITE_DENIED';
/** 候选：调动申请草稿（实际执行日顺延）与转正草稿（不顺延，计划日 10-08 早于 L 的实际执行日 10-10，review r2 P2-1）。 */
const CANDIDATES = [
  ['调动草稿', true],
  ['转正草稿', 'regularization'],
] as const;
const scene = (label: string, candidate: boolean | 'regularization') =>
  operatorScene(database().db, label, true, false, candidate);

describe.each(CANDIDATES)('AC-TRF-68 候选整单拒绝（%s）', (kind, candidate) => {
  it.each([
    ['写前范围外', SCOPE, 'before'],
    ['部门无写权', FIELD, 'field'],
  ])('审批同意：候选%s，审批完成但重建零写入，申请记 RULE_REJECTED', async (_label, code, denial) => {
    const x = await scene(`f036-s5p-68-approval-${denial}-${kind}`, candidate);
    x.restrict(denial === 'before' ? [x.to] : [x.from, x.to], {
      writePlace: denial !== 'field',
      deniedField: 'departmentId',
    });
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    expect(await x.business()).toMatchObject({
      status: 'approved',
      record: null,
      activation: { status: 'failed', failureCount: 1, failureReason: 'RULE_REJECTED' },
    });
    expect(await x.state()).toEqual(x.before);
    expect((await x.w.business(x.inflight.id!)).fields).toMatchObject({
      departmentId: x.from,
      place: x.inflight.place,
    });
    expect(await x.audits()).toEqual([]);
    expect(await x.failures()).toEqual([ruleFailure(code)]);
  });

  it('HR 重试入口同样整单拒绝；补足范围和字段权后重试成功，候选被替换', async () => {
    const x = await scene(`f036-s5p-68-retry-${kind}`, candidate);
    x.restrict([x.to]);
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    const { revision } = await x.business();
    x.restrict([x.to]);
    const denied = await x.retry(revision);
    expect(denied.status).toBe(200);
    expect(await x.business()).toMatchObject({ status: 'approved', activation: { status: 'failed' } });
    expect(await x.state()).toEqual(x.before);
    expect(await x.failures()).toEqual([ruleFailure(SCOPE), ruleFailure(SCOPE, 'retry')]);

    x.restrict([x.from, x.to]);
    expect(await x.w.json(await x.retry((await x.business()).revision))).toMatchObject({ status: 'effective' });
    expect((await x.w.business(x.inflight.id!)).fields).toMatchObject({ departmentId: x.to, place: x.inflight.place });
  });

  it('HR 重试：候选写前写后都可见、仅缺部门字段写权，整单拒绝，三处零写入（review r3 P2-4）', async () => {
    const x = await scene(`f036-s5p-68-retry-field-${kind}`, candidate);
    x.restrict([x.to]);
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    x.restrict([x.from, x.to], { writePlace: false, deniedField: 'departmentId' });
    expect((await x.retry((await x.business()).revision)).status).toBe(200);
    expect(await x.business()).toMatchObject({ status: 'approved', record: null, activation: { status: 'failed' } });
    expect(await x.failures()).toEqual([ruleFailure(SCOPE), ruleFailure(FIELD, 'retry')]);
    expect(await x.state()).toEqual(x.before);
    expect((await x.w.business(x.inflight.id!)).fields).toMatchObject({ departmentId: x.from });
    expect(await x.audits()).toEqual([]);
  });

  it('替换后真实查询：调入部门角色经读取入口看到被替换成调入部门的候选', async () => {
    const x = await scene(`f036-s5p-68-roles-${kind}`, candidate);
    x.restrict([x.to]);
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    x.restrict([x.from, x.to]);
    expect((await x.retry((await x.business()).revision)).status).toBe(200);
    x.restrict([x.to], { currentEmployment: false, entry: true });
    const read = await x.read(`/businesses/${x.inflight.id}`);
    expect(read.status, await read.clone().text()).toBe(200);
    expect(await read.json()).toMatchObject({ fields: { departmentId: x.to, place: x.inflight.place } });
    // 只有旧部门范围的角色（不含员工当前部门）：候选已改成调入部门，同一次读取查不到（统一 404，不泄露存在）。
    x.restrict([x.from], { currentEmployment: false, entry: true });
    expect((await x.read(`/businesses/${x.inflight.id}`)).status).toBe(404);
  });
});
