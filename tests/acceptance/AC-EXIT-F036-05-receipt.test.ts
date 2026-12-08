/**
 * AC-EXIT-F036-05（F-641，DEC-1147 / DEC-1016）：g／h 回退门禁的回执口径，这里是条件 h（迟到离职）。
 * 受限审批人批准迟到离职，区间内另有别人名下看不见的调动草稿：回执（HTTP 状态、响应体、对外明细含 `failureReason`、
 * 业务状态）与“没有这条草稿”逐字一致；有权限的审批人 / HR 仍看到 `REBUILD_REQUIRED` 与拦路项；失败仍零写入。
 * 成对夹具：同权限、同顺序，只差隐藏草稿存在与否。入口全部是真实 HTTP（审批任务同意、HR 重试）。
 */
import './support/exit-gate-enforced.js';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { lateLeaveScene, stripIds } from './AC-EXIT-F036-05-support.js';

const database = useTestDb();
const scene = (label: string, hidden: Parameters<typeof lateLeaveScene>[2]) =>
  lateLeaveScene(database().db, `f641-${label}`, hidden);

/** 操作人能看到的全部对外结果：审批响应、业务状态与激活明细、生效尝试记录。 */
async function receipt(x: Awaited<ReturnType<typeof scene>>) {
  const approval = await x.approve();
  const business = await x.business();
  return stripIds({
    approval,
    business: { status: business.status, kind: business.kind, activation: business.activation },
    attempts: (await x.failures()).map(({ trigger, outcome, reason }) => ({ trigger, outcome, reason })),
  }) as Record<string, unknown>;
}

describe('AC-EXIT-F036-05 迟到离职：受限审批人的回执口径（DEC-1147）', () => {
  it('受限审批人：区间内有看不见的草稿 ≡ 没有该草稿（状态码、响应体、failureReason、业务状态逐字一致）', async () => {
    const clean = await scene('pair', 'none');
    clean.restrict();
    const withHidden = await scene('pair', 'hidden');
    withHidden.restrict();
    const expected = await receipt(clean);
    const actual = await receipt(withHidden);
    expect(actual).toEqual(expected);
    expect(actual).toMatchObject({ approval: { status: 200 }, business: { status: 'effective', activation: null } });
    // 离职落地后按既有离职效果（DEC-626）作废该员工最后工作日之后的在途申请；离职已落到时间轴上
    expect((await withHidden.w.business(withHidden.draft!.id)).status).toBe('voided');
    expect((await withHidden.state()).timeline.map(({ id }) => id)).toContain(withHidden.leave.id);
  });

  it('有权限的审批人（范围看得见草稿）仍看到 REBUILD_REQUIRED 与拦路项，失败零写入', async () => {
    const x = await scene('authorised-all', 'hidden');
    const before = await x.state();
    const result = await x.approve();
    expect(result.status).toBe(200);
    expect(await x.business()).toMatchObject({
      status: 'approved',
      activation: { status: 'failed', failureCount: 1, failureReason: 'REBUILD_REQUIRED' },
    });
    expect(await x.failures()).toMatchObject([
      { outcome: 'failed', reason: 'REBUILD_REQUIRED', detail: { blockers: [{ id: x.draft!.id }], truncated: false } },
    ]);
    expect(await x.state()).toEqual(before);
  });

  it('受限审批人：草稿在自己范围内（看得见）→ REBUILD_REQUIRED，明细只列这一条，零写入', async () => {
    const x = await scene('visible-restricted', 'visible');
    x.restrict();
    const before = await x.state();
    expect((await x.approve()).status).toBe(200);
    expect(await x.business()).toMatchObject({
      status: 'approved',
      activation: { status: 'failed', failureReason: 'REBUILD_REQUIRED' },
    });
    expect(await x.failures()).toMatchObject([
      { reason: 'REBUILD_REQUIRED', detail: { blockers: [{ id: x.draft!.id }] } },
    ]);
    expect(await x.state()).toEqual(before);
  });

  it('全范围 HR 重试：区间内有草稿的迟到离职仍拒绝并写出拦路项（授权身份看得到原因）', async () => {
    const x = await scene('hr-retry', 'hidden');
    await x.approve();
    const retried = await x.retry();
    expect(retried.status).toBe(200);
    expect(await x.failures()).toMatchObject([
      { trigger: 'approval', reason: 'REBUILD_REQUIRED' },
      { trigger: 'retry', reason: 'REBUILD_REQUIRED', detail: { blockers: [{ id: x.draft!.id }] } },
    ]);
    expect(await x.business()).toMatchObject({ status: 'approved', activation: { failureCount: 2 } });
  });
});
