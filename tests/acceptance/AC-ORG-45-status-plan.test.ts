/**
 * AC-ORG-45（F-036 S4′）：状态传播的规划规则（设计 §6.5.2 第 2 步、第 4 步），直接对规划内核断言。
 * 转正推后的回滚命令（来源 R 的旧位置在区间起点）按自己记下的 from → to 入选，不要求来源仍在原位置；
 * 迟到调动的计划日之后不能有独立业务（条件 b），所以推后区间内的目标无法经完整定时任务到达重建，这里只验规划。
 */
import { EMPLOYEE_STATUS, planLateRebuild, type RebuildRecord, type StatusCommand } from '@italent/domain';
import { describe, expect, it } from 'vitest';

const { probation, regular, pendingEntry } = EMPLOYEE_STATUS;
const rollback: StatusCommand = { seq: 10n, sourceId: 'R', from: regular, to: probation };

const record = (id: string, date: string, employeeStatus: number, statusCommands: StatusCommand[]): RebuildRecord => ({
  id,
  date,
  to: null,
  values: new Map(),
  fields: [],
  employeeStatus,
  statusCommands,
});

function plan(records: RebuildRecord[], predecessorStatus: number) {
  const result = planLateRebuild(
    records,
    { id: 'P', values: new Map(), employeeStatus: predecessorStatus },
    'L',
    new Map(),
  );
  if (!('steps' in result)) throw new Error('规划缺事实');
  return new Map(result.steps.map((step) => [step.id, step]));
}

describe('F-036 S4′ 状态传播规划', () => {
  it('AC-ORG-45 推后的回滚命令：前驱状态等于 from 的目标改回试用，来源行指向转正单；没有命令的目标保持库中状态', () => {
    const steps = plan(
      [record('inside', '2026-10-03', regular, [rollback]), record('untouched', '2026-10-05', regular, [])],
      regular,
    );
    expect(steps.get('inside')).toMatchObject({ employeeStatus: probation });
    expect(steps.get('inside')!.origins).toContainEqual(
      expect.objectContaining({
        fieldCode: 'status:employeeStatus',
        originKind: 'status-propagate',
        sourceRecordId: 'R',
      }),
    );
    // 区间外的目标没有这条命令：沿用库中状态，不被前一条的试用状态带走。
    expect(steps.get('untouched')!.employeeStatus).toBeUndefined();
  });

  it('AC-ORG-45 命令按前驱状态逐条判断：前驱不是 from 时目标跟随前驱，库中状态已等于结果时不重复写', () => {
    const steps = plan(
      [record('follows', '2026-10-03', regular, [rollback]), record('already', '2026-10-04', probation, [rollback])],
      probation,
    );
    // 前驱是试用，命令的 from=正式不匹配：状态按“复制前驱”取试用（库中是正式，所以要写），来源不是命令。
    expect(steps.get('follows')).toMatchObject({ employeeStatus: probation });
    expect(steps.get('follows')!.origins).toContainEqual(
      expect.objectContaining({ fieldCode: 'status:employeeStatus', sourceRecordId: null }),
    );
    expect(steps.get('already')!.employeeStatus, '库中已是试用，无需改').toBeUndefined();
  });

  it('AC-ORG-45 没有状态命令的目标（含待入职）保持自己的状态，不被前一条带走', () => {
    const steps = plan([record('onboarding', '2026-10-03', pendingEntry, [])], regular);
    expect(steps.get('onboarding')!.employeeStatus).toBeUndefined();
    expect(steps.get('onboarding')!.origins.filter(({ fieldCode }) => fieldCode === 'status:employeeStatus')).toEqual(
      [],
    );
  });
});
