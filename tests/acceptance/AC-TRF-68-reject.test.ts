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
const scene = (label: string) => operatorScene(database().db, label, true, false, true);

describe('AC-TRF-68 候选整单拒绝', () => {
  it.each([
    ['写前范围外', SCOPE, 'before'],
    ['部门无写权', FIELD, 'field'],
  ])('审批同意：候选%s，审批完成但重建零写入，申请记 RULE_REJECTED', async (_label, code, denial) => {
    const x = await scene(`f036-s5p-68-approval-${denial}`);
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
    expect((await x.w.business(x.inflight.id!)).fields).toMatchObject({ departmentId: x.from, place: '候选地点' });
    expect(await x.audits()).toEqual([]);
    expect(await x.failures()).toEqual([ruleFailure(code)]);
  });

  it('HR 重试入口同样整单拒绝；补足范围和字段权后重试成功，候选被替换', async () => {
    const x = await scene('f036-s5p-68-retry');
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
    expect((await x.w.business(x.inflight.id!)).fields).toMatchObject({ departmentId: x.to, place: '候选地点' });
  });
});
