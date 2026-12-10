/**
 * AC-TRF-68（F-036 S5′，DEC-1016 / DEC-178 / DEC-1158）：迟到落地的向后更新候选有写字段权缺失时整单拒绝，
 * 零写入；外部措辞与组织调整目标一致（同一 `requireRebuildScope`），不泄露候选是谁、什么状态。
 * 候选对操作人范围外（写前部门不可见）不再整单拒绝：不是目标，迟到调动照常生效、草稿不改写（DEC-1158，
 * 成对验收在 AC-TRF-68-hidden-skip）。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { operatorScene, ruleFailure } from './AC-TRF-73-support.js';

const database = useTestDb();
const FIELD = 'REBUILD_FIELD_WRITE_DENIED';
/** 候选：调动申请草稿（实际执行日顺延）与转正草稿（不顺延，计划日 10-08 早于 L 的实际执行日 10-10，review r2 P2-1）。 */
const CANDIDATES = [
  ['调动草稿', true],
  ['转正草稿', 'regularization'],
] as const;
const scene = (label: string, candidate: boolean | 'regularization') =>
  operatorScene(database().db, label, true, false, candidate);

describe.each(CANDIDATES)('AC-TRF-68 候选整单拒绝（%s）', (kind, candidate) => {
  it('审批同意：候选部门无写权，审批完成但重建零写入，申请记 RULE_REJECTED', async () => {
    const x = await scene(`f036-s5p-68-approval-field-${kind}`, candidate);
    x.restrict([x.from, x.to], { writePlace: false, deniedField: 'departmentId' });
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
    expect(await x.failures()).toEqual([ruleFailure(FIELD)]);
  });

  it('审批同意：候选写前范围外不是目标，迟到调动照常生效，草稿不改写（DEC-1158）', async () => {
    const x = await scene(`f036-s5p-68-approval-skip-${kind}`, candidate);
    x.restrict([x.to], { writePlace: true, deniedField: 'departmentId' });
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    expect(await x.business()).toMatchObject({ status: 'effective', activation: null });
    expect(await x.failures()).toEqual([]);
    expect((await x.w.business(x.inflight.id!)).fields).toMatchObject({
      departmentId: x.from,
      place: x.inflight.place,
    });
    expect(await x.audits()).toEqual([]);
  });

  it('HR 重试入口同样整单拒绝；补足字段权后重试成功，候选被替换', async () => {
    const x = await scene(`f036-s5p-68-retry-${kind}`, candidate);
    x.restrict([x.from, x.to], { writePlace: false, deniedField: 'departmentId' });
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    const { revision } = await x.business();
    const denied = await x.retry(revision);
    expect(denied.status).toBe(200);
    expect(await x.business()).toMatchObject({ status: 'approved', activation: { status: 'failed' } });
    expect(await x.state()).toEqual(x.before);
    expect(await x.failures()).toEqual([ruleFailure(FIELD), ruleFailure(FIELD, 'retry')]);

    x.restrict([x.from, x.to]);
    expect(await x.w.json(await x.retry((await x.business()).revision))).toMatchObject({ status: 'effective' });
    expect((await x.w.business(x.inflight.id!)).fields).toMatchObject({ departmentId: x.to, place: x.inflight.place });
  });

  it('替换后真实查询：调入部门角色经读取入口看到被替换成调入部门的候选', async () => {
    const x = await scene(`f036-s5p-68-roles-${kind}`, candidate);
    x.restrict([x.from, x.to]);
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    expect(await x.business()).toMatchObject({ status: 'effective' });
    x.restrict([x.to], { currentEmployment: false, entry: true });
    const read = await x.read(`/businesses/${x.inflight.id}`);
    expect(read.status, await read.clone().text()).toBe(200);
    expect(await read.json()).toMatchObject({ fields: { departmentId: x.to, place: x.inflight.place } });
    // 只有旧部门范围的角色（不含员工当前部门）：候选已改成调入部门，同一次读取查不到（统一 404，不泄露存在）。
    x.restrict([x.from], { currentEmployment: false, entry: true });
    expect((await x.read(`/businesses/${x.inflight.id}`)).status).toBe(404);
  });
});
