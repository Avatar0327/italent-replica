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
import { differences, lateLeaveScene, stripIds } from './AC-EXIT-F036-05-support.js';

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

  it('998 可见、无隐藏（未超限）对比 998 + 3：同一受限身份，完整 HTTP 状态与响应体只有登记的差异', async () => {
    const mixed = await crowded('diff-mixed', 998, 3);
    const clean = await crowded('diff-clean', 998, 0);
    const over = await outputs(mixed.x);
    const under = await outputs(clean.x);
    // 审批动作的 HTTP 状态与响应体：受限读者在审批这一步看不出任何差别
    expect(plain(over.approval, 'f641c-diff-mixed')).toEqual(plain(under.approval, 'f641c-diff-clean'));
    // 通用详情、离职详情、生效待办（含 HTTP 状态）：差异只能出在下面这张登记表里（[超限侧, 未超限侧]；undefined = 该路径不存在）。
    // 登记的是“超限不落地”与“998 条被作废后落地”两个后果，没有任何一项来自隐藏的 3 条申请。
    const code = CODE;
    const registered = {
      'exit.body.status': ['approved', 'effective'],
      'exit.body.activation': [undefined, null],
      'exit.body.activation.status': ['failed', undefined],
      'exit.body.activation.reason': [code, undefined],
      'exit.body.activation.blockedByBusinessId': [null, undefined],
      'exit.body.events[3].eventNo': [undefined, 4],
      'exit.body.events[3].state': [undefined, 'effective'],
      'exit.body.events[3].createdAt': [undefined, '<time>'],
      'exit.body.effects[1].phase': [undefined, 'effective'],
      'exit.body.effects[1].kind': [undefined, 'application_voided'],
      'exit.body.effects[1].count': [undefined, 998],
      'exit.body.effects[2].phase': [undefined, 'effective'],
      'exit.body.effects[2].kind': [undefined, 'establishment_pre_released'],
      'exit.body.effects[2].count': [undefined, 1],
      'generic.body.status': ['approved', 'effective'],
      'generic.body.activation': [undefined, null],
      'generic.body.activation.status': ['failed', undefined],
      'generic.body.activation.failureReason': [code, undefined],
      'generic.body.activation.failureCount': [1, undefined],
      'generic.body.activation.lastAttemptAt': ['<time>', undefined],
      'generic.body.activation.blockedByBusinessId': [null, undefined],
      'todos.body.items[0].id': ['<id>', undefined],
      'todos.body.items[0].kind': ['leave', undefined],
      'todos.body.items[0].employeeId': ['<id>', undefined],
      'todos.body.items[0].effectiveDate': ['2026-10-06', undefined],
      'todos.body.items[0].activation.status': ['failed', undefined],
      'todos.body.items[0].activation.failureReason': [code, undefined],
      'todos.body.items[0].activation.failureCount': [1, undefined],
      'todos.body.items[0].activation.lastAttemptAt': ['<time>', undefined],
      'todos.body.items[0].activation.blockedByBusinessId': [null, undefined],
    };
    const shown = (value: Awaited<ReturnType<typeof outputs>>, label: string) =>
      plain({ generic: value.generic, exit: value.exit, todos: value.todos }, label);
    expect(differences(shown(over, 'f641c-diff-mixed'), shown(under, 'f641c-diff-clean'))).toEqual(registered);
    // 反向自证：表外多一个无关字段（未超限侧的离职详情多出一项备注），对比表就对不上
    const leaked = structuredClone(shown(under, 'f641c-diff-clean')) as { exit: { body: Record<string, unknown> } };
    leaked.exit.body.remark = '合成备注';
    expect(differences(shown(over, 'f641c-diff-mixed'), leaked)).not.toEqual(registered);
    // 内部尝试记录：超限侧一条 failed，明细只有常量上限；未超限侧没有该失败码
    expect(under.business).toMatchObject({ status: 'effective', activation: null });
    expect(over.business).toMatchObject({ status: 'approved', activation: { status: 'failed', failureReason: CODE } });
    expect(over.attempts).toEqual([{ trigger: 'approval', outcome: 'failed', reason: CODE, detail: { limit: 1000 } }]);
    expect(under.attempts.map(({ reason }) => reason)).not.toContain(CODE);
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
