/**
 * AC-EXIT-F036-05（F-641 第 3 轮，DEC-1181 A1）：作废上限 VOID_LIMIT = 1000 登记为披露例外（同 DEC-1157 Z 的做法）。
 * 离职生效勾选“终止普通调动”时，候选是员工名下全部在途申请（不按办理人范围裁剪），超过 1000 条整单拒绝并记
 * EXIT_APPLICATIONS_TOO_MANY；受限审批人因此能得知“合计 ≥1001 条”这一件事，且仅此一件：
 *  ① 998 条可见 + 3 条隐藏 与 1001 条全可见，受限读者的全部公开出口逐字一致（看不出哪些隐藏、多少隐藏、什么内容）；
 *  ② 998 条可见、无隐藏（未超限）与 ① 对比，可区分的只有“生效结果与 EXIT_APPLICATIONS_TOO_MANY 这个码”；
 *  ③ 整单拒绝零写入：可见与隐藏申请都未被作废。
 * 设计 §6.4 登记；不改上限语义与原子性（DEC-626、F-237、F-241）。
 */
import './support/exit-gate-enforced.js';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { lateLeaveScene, stripIds } from './AC-EXIT-F036-05-support.js';

const database = useTestDb();
const CODE = 'EXIT_APPLICATIONS_TOO_MANY';
type Scene = Awaited<ReturnType<typeof lateLeaveScene>>;

/** 草稿计划日在迟到窗口 [10-06, 10-10) 之外：窗口内的可见草稿会先被步骤 0b 判 REBUILD_REQUIRED，本组只测步骤 1 的上限。 */
const AFTER_WINDOW = '2026-10-20';

/** 受限审批人（范围只含调出部门）办理时，员工名下共有 visible 条可见 + hidden 条隐藏（调入部门）的在途调动草稿。 */
async function crowded(label: string, visible: number, hidden: number) {
  const x = await lateLeaveScene(database().db, `f641c-${label}`, 'visible', AFTER_WINDOW);
  await x.seed(x.draft!.id, visible - 1, x.s.from);
  const hiddenDraft =
    hidden > 0
      ? await x.w.application(x.ids.employee, { departmentId: x.s.to }, { effectiveDate: AFTER_WINDOW })
      : undefined;
  if (hiddenDraft) await x.seed(hiddenDraft.id, hidden - 1, x.s.to);
  x.restrict();
  return { x, hiddenDraft };
}

/** 受限审批人办理后能看到的全部公开出口。 */
async function outputs(x: Scene) {
  const approval = await x.approve();
  const business = await x.business();
  const { generic, exit } = await x.reads();
  const todos = await x.activationTodos();
  return {
    approval,
    business: { status: business.status, kind: business.kind, activation: business.activation },
    attempts: (await x.failures()).map(({ trigger, outcome, reason, detail }) => ({
      trigger,
      outcome,
      reason,
      detail,
    })),
    generic,
    exit,
    todos,
  };
}

/** 两套夹具各有自己的随机标识与租户标签：全部换成占位后再逐字比较；隐藏申请与部门的真实标识另行断言不出现。 */
const plain = (value: unknown, label: string) =>
  stripIds(
    JSON.parse(
      JSON.stringify(value)
        .split(label)
        .join('<label>')
        .replace(/APV_[0-9a-f]{32}/g, 'APV_<n>'),
    ),
  );

describe('AC-EXIT-F036-05 作废上限披露例外（DEC-1181 A1）', () => {
  it('998 可见 + 3 隐藏 与 1001 全可见：受限读者全部公开出口逐字一致，只有“超限”这一件事可知', async () => {
    const mixed = await crowded('mixed', 998, 3);
    const open = await crowded('open', 1001, 0);
    const actual = await outputs(mixed.x);
    const expected = await outputs(open.x);
    expect(actual.business).toMatchObject({ status: 'approved', activation: { failureReason: CODE } });
    expect(plain(actual, 'f641c-mixed')).toEqual(plain(expected, 'f641c-open'));
    // 回执里没有任何计数、隐藏申请的标识或部门
    const text = JSON.stringify(actual);
    expect(text).not.toContain(mixed.hiddenDraft!.id);
    expect(text).not.toContain(mixed.x.ids.to);
    // 唯一的数字是失败明细里的常量上限；合计数（998 / 1001）不出现；隐藏条数（3 vs 0）由上面的整份逐字一致保证
    expect(text.replace('"limit":1000', '')).not.toMatch(/[:,[](998|1001|1000)[,}\]]/);
  }, 600_000);

  it('998 可见、无隐藏（未超限）对比 998 + 3：差异只在生效结果与 EXIT_APPLICATIONS_TOO_MANY 这个码', async () => {
    const mixed = await crowded('diff-mixed', 998, 3);
    const clean = await crowded('diff-clean', 998, 0);
    const over = await outputs(mixed.x);
    const under = await outputs(clean.x);
    // 审批动作本身与审批响应一致：受限读者在审批这一步看不出任何差别
    expect(plain(over.approval, 'f641c-diff-mixed')).toEqual(plain(under.approval, 'f641c-diff-clean'));
    // 允许的差异表：业务状态 / 生效失败原因码 / 尝试记录，其余结构逐字相同
    expect(under.business).toMatchObject({ status: 'effective', activation: null });
    expect(over.business).toMatchObject({
      status: 'approved',
      activation: { status: 'failed', failureReason: CODE },
    });
    expect(under.attempts.map(({ outcome, reason }) => ({ outcome, reason }))).not.toContainEqual({
      outcome: 'failed',
      reason: CODE,
    });
    expect(over.attempts).toEqual([{ trigger: 'approval', outcome: 'failed', reason: CODE, detail: { limit: 1000 } }]);
    expect(
      stripIds(over.todos.body.items.map((item) => (item.activation as { failureReason: string }).failureReason)),
    ).toEqual([CODE]);
    expect(under.todos.body.items).toEqual([]);
  }, 600_000);

  it('整单拒绝零写入：可见与隐藏的申请都没有被作废', async () => {
    const { x, hiddenDraft } = await crowded('atomic', 998, 3);
    const before = await x.state();
    await x.approve();
    expect(await x.state()).toEqual(before);
    expect((await x.w.business(x.draft!.id)).status).toBe('draft');
    expect((await x.w.business(hiddenDraft!.id)).status).toBe('draft');
    expect(await x.voidedLedger()).toEqual([]);
  }, 600_000);
});
