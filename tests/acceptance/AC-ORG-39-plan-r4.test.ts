/**
 * AC-ORG-39（F-036 S4′ 第 4 轮）：重放命令收敛时的两条边界，直接对规划内核断言（设计 §6.5.2 第 2 步）。
 * - 起点复制被目标级拒绝的字段，之后不得再撤回旧传播、不得补任何来源行：被拒字段“不记来源行”，库值与旧来源原样保留。
 * - 命令链回到起点、末条命令仍是库中同一条传播结果（来源、版本、值都没变）时，载荷与来源行都零写入。
 */
import { planLateRebuild, rebuildFactKey, type RebuildFacts, type RebuildRecord } from '@italent/domain';
import { describe, expect, it } from 'vitest';

const MANAGER = 'preset:directManagerId';
const PLACE = 'preset:place';
const DATE = '2026-10-07';

const config = [MANAGER, PLACE];

function plan(record: RebuildRecord, predecessor: Record<string, unknown>, facts: RebuildFacts = new Map()) {
  const result = planLateRebuild([record], { id: 'P', values: new Map(Object.entries(predecessor)) }, 'L', facts);
  if (!('steps' in result)) throw new Error('规划缺事实');
  return result.steps[0]!;
}

describe('F-036 S4′ 第 4 轮：起点被拒的字段不撤回旧传播', () => {
  // O 的经理字段库中是 B，来源是 H 把 A 传播成 B 的命令；L 的经理 C 在 O 的区间里成环，起点复制被拒。
  const cycleKey = rebuildFactKey({
    fieldCode: MANAGER,
    value: 'C',
    date: DATE,
    window: { targetId: 'O', from: DATE, to: null },
  });
  const rejectedFacts: RebuildFacts = new Map([[cycleKey, 'REPORTING_CYCLE']]);
  const command = {
    seq: 5n,
    sourceId: 'H',
    sourceVersionNo: 2,
    changes: [{ field: MANAGER, before: 'A', after: 'B' }],
    config,
  };

  it.each([
    { name: '没有人工底值', base: undefined },
    { name: '有人工底值', base: { kind: 'hr-input' as const, value: 'B', seq: 3n } },
  ])('AC-ORG-39 起点被拒（$name）：值与旧来源保持，该字段零新增来源行，回执只记一次拒绝', ({ base }) => {
    const step = plan(
      {
        id: 'O',
        date: DATE,
        to: null,
        values: new Map([[MANAGER, 'B']]),
        commands: [command],
        propagated: new Map([
          [MANAGER, { seq: 6n, sourceId: 'H', sourceVersionNo: 2, value: 'B', ...(base ? { base } : {}) }],
        ]),
        fields: [{ fieldCode: MANAGER, originKind: 'copy', sourceRecordId: 'X' }],
      },
      { [MANAGER]: 'C' },
      rejectedFacts,
    );
    expect(step.values.get(MANAGER), '库值保持').toBe('B');
    expect(step.changes).toEqual([]);
    expect(
      step.origins.filter(({ fieldCode }) => fieldCode === MANAGER),
      '被拒字段不记来源行',
    ).toEqual([]);
    expect(step.skipped).toEqual([{ field: 'directManagerId', reason: 'REPORTING_CYCLE' }]);
  });
});

describe('F-036 S4′ 第 4 轮：起点被拒的字段不再重放命令', () => {
  it('AC-ORG-39 库中值恰等于后一条命令的变动前：仍保持库值，不改写也不记来源行', () => {
    const rejected = rebuildFactKey({
      fieldCode: MANAGER,
      value: 'C',
      date: DATE,
      window: { targetId: 'O', from: DATE, to: null },
    });
    const allowed = rebuildFactKey({
      fieldCode: MANAGER,
      value: 'D',
      date: DATE,
      window: { targetId: 'O', from: DATE, to: null },
    });
    const step = plan(
      {
        id: 'O',
        date: DATE,
        to: null,
        values: new Map([[MANAGER, 'B']]),
        commands: [
          {
            seq: 7n,
            sourceId: 'H',
            sourceVersionNo: 3,
            changes: [{ field: MANAGER, before: 'B', after: 'D' }],
            config,
          },
        ],
        fields: [{ fieldCode: MANAGER, originKind: 'copy', sourceRecordId: 'X' }],
      },
      { [MANAGER]: 'C' },
      new Map([
        [rejected, 'REPORTING_CYCLE'],
        [allowed, true],
      ]),
    );
    expect(step.values.get(MANAGER)).toBe('B');
    expect(step.changes).toEqual([]);
    expect(step.origins.filter(({ fieldCode }) => fieldCode === MANAGER)).toEqual([]);
  });
});

describe('F-036 S4′ 第 4 轮：命令链回到起点时先核对末条依据', () => {
  // H 先把工作地甲改乙、再改回甲，两条都传播到 O；O 的库值是甲，有效来源是第二条命令（H 的第 3 版）。
  const chain = [
    { seq: 1n, sourceId: 'H', sourceVersionNo: 2, changes: [{ field: PLACE, before: '甲', after: '乙' }], config },
    { seq: 2n, sourceId: 'H', sourceVersionNo: 3, changes: [{ field: PLACE, before: '乙', after: '甲' }], config },
  ];
  const record = (versionNo: number): RebuildRecord => ({
    id: 'O',
    date: DATE,
    to: null,
    values: new Map([[PLACE, '甲']]),
    commands: chain,
    propagated: new Map([[PLACE, { seq: 9n, sourceId: 'H', sourceVersionNo: versionNo, value: '甲' }]]),
    fields: [{ fieldCode: PLACE, originKind: 'copy', sourceRecordId: 'P' }],
  });

  it('AC-ORG-39 末条命令仍是库中同一条传播结果（来源、版本、值都没变）：载荷与来源行都零写入', () => {
    const step = plan(record(3), { [PLACE]: '甲' });
    expect(step.values.get(PLACE)).toBe('甲');
    expect(step.changes).toEqual([]);
    expect(
      step.origins.filter(({ fieldCode }) => fieldCode === PLACE),
      '不撤回也不补行',
    ).toEqual([]);
  });

  it('AC-ORG-39 对照：库中传播结果依据的是别的版本时，值虽相同仍撤回旧传播', () => {
    const step = plan(record(2), { [PLACE]: '甲' });
    expect(step.origins.filter(({ fieldCode }) => fieldCode === PLACE)).toContainEqual(
      expect.objectContaining({ originKind: 'fallback', refSeq: 9n }),
    );
  });
});
