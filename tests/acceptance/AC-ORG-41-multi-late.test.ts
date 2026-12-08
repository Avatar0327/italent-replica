/**
 * AC-ORG-41（F-036 S6′，设计 §6.5.3、§6.8、DEC-1128 去掉条件 g）：同周期多笔迟到时派生序列的第二次重建。
 * 夹具同 AC-ORG-41.test.ts：L 计划日 10-05、O 生效日 10-07、O2 生效日 10-11、实际执行日 10-10；
 * 另一笔迟到调动 L2 计划日 10-06（排在 O 之前），与 L 同一次调度先后落地。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { sequenceScene, type SequenceScene } from './AC-ORG-41-support.js';
import { 乙, 丙, multiLateScene } from './AC-TRF-70-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const ACTUAL = '2026-10-10';

/** 业务的状态（读 GET /businesses/:id）。 */
async function statusOf(s: SequenceScene, id: string) {
  const response = await s.w.request('GET', `/businesses/${id}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { status: string }).status;
}

/** 与 L 同周期的第二笔迟到直接调动（计划日 10-06）。 */
async function secondLate(s: SequenceScene, fields: Record<string, unknown>) {
  return s.w.business(
    s.person.id,
    { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-06', fields: { place: '第二笔地点', ...fields } },
    (await s.w.getEmployee(s.person.id)).revision,
  );
}

describe('AC-ORG-41 第二次重建与往返', () => {
  it('第二次重建不重读配置：L 重建时已追加 (post-sequence, Y) 锚点，L2 落地命中它，序列值不变、不追加来源行', async () => {
    const s = await sequenceScene(database().db, `f036-s6p-41-second-${uniqueSuffix()}`, 'post');
    const { c } = s.sequences;
    // 第二笔迟到在 HR 更正入职记录之前提交（此时它还是未来待生效的申请，不是补录的已生效记录）；它显式写入职务 Y，
    // 申请里保存的快照因此不带更正前的旧职务（入职记录的更正不向已存在的待生效申请传播）。
    const second = await secondLate(s, { postId: s.postY.id });
    await s.changeSequence('posts', s.postY.id, c.id, '2026-10-08');
    await s.editHire({ postId: s.postY.id });
    expect(await s.run(ACTUAL)).toMatchObject({ failed: [], errors: [] });
    for (const id of [s.late.id, second.id]) expect(await statusOf(s, id)).toBe('effective');
    // 两次重建后 O、O2 的职务 Y 与序列 2 一致，序列字段上只有第一次重建追加的那一条 (post-sequence, Y) 锚点。
    for (const id of [s.o.id, s.o2.id]) {
      expect.soft((await s.read(id)).fields, id).toMatchObject({ postId: s.postY.id, sequenceId: c.id });
      const anchors = (await s.originsOf(id, 'preset:sequenceId')).filter(({ ref }) => ref === s.postY.id);
      expect.soft(anchors, id).toEqual([{ kind: 'derive', rule: 'post-sequence', ref: s.postY.id, value: c.id }]);
    }
    // L2 显式写入职务 Y；它自己的序列也命中同一条锚点。
    expect((await s.read(second.id)).fields).toMatchObject({ postId: s.postY.id, sequenceId: c.id });
  });

  it('往返 A→B→A：第一次重建 O 取排在它之前的待生效 L2 的职务 Y，L2 落地后 O 取回 X，命中 X 的旧锚点，不读 X 当前的配置', async () => {
    const s = await sequenceScene(database().db, `f036-s6p-41-roundtrip-${uniqueSuffix()}`, 'post');
    const { b, d } = s.sequences;
    // X 当前的序列配置在落地之前改成了 D；若第二次重建重读配置，O 会拿到 D，而旧锚点 (post-sequence, X) 记的是 B。
    const second = await secondLate(s, { postId: s.postY.id });
    await s.changeSequence('posts', s.postX.id, d.id, '2026-10-08');
    expect(await s.run(ACTUAL)).toMatchObject({ failed: [], errors: [] });
    for (const id of [s.late.id, second.id]) expect(await statusOf(s, id)).toBe('effective');
    // L 先落地时 L2 仍是排在 O 之前的待生效申请，O 复制它的职务 Y；L2 随后落地到 10-10，O 只剩入职记录这个前驱，职务回到 X。
    expect((await s.read(s.o.id)).fields).toMatchObject({ postId: s.postX.id, sequenceId: b.id });
    // 最后一条锚点是 X 的旧锚点（值仍是 B，不是 X 当前配置的 D）。
    expect((await s.originsOf(s.o.id, 'preset:sequenceId')).at(-1)).toMatchObject({
      rule: 'post-sequence',
      ref: s.postX.id,
      value: b.id,
    });
    // O2 排在两笔迟到之后，复制最终前驱 L2 的职务 Y。
    expect((await s.read(s.o2.id)).fields).toMatchObject({ postId: s.postY.id });
    expect((await s.read(second.id)).fields).toMatchObject({ postId: s.postY.id });
  });
});

describe('AC-ORG-41 交换落地先后', () => {
  /** 组织调整 O（10-13，复制前驱）排在两笔迟到的落地日 10-12 之后；两笔都在 10-12 批准落地，只交换批准先后。 */
  async function swapped(order: 'L1-L2' | 'L2-L1') {
    const s = await multiLateScene(database().db, `f036-s6p-41-swap-${order}-${uniqueSuffix()}`);
    const l1 = await s.late('2026-10-05', 乙);
    const l2 = await s.late('2026-10-07', 丙);
    const o = await s.rename('2026-10-13');
    for (const [index, target] of (order === 'L1-L2' ? [l1, l2] : [l2, l1]).entries()) await s.approveAt(target, index);
    const place = await s.placeOf(o.id);
    const normalized = JSON.parse(
      JSON.stringify(place).replaceAll(l1.id, 'L1').replaceAll(l2.id, 'L2'),
    ) as typeof place;
    return { s, o, place: normalized };
  }

  it('组织调整 O 复制最终前驱 L2 的工作地，两种落地顺序下取值与来源折叠状态相同', async () => {
    const a = await swapped('L1-L2');
    const b = await swapped('L2-L1');
    expect(a.place.value).toBe(丙);
    expect(a.place.writer).toEqual({ kind: 'copy', source: 'L2', value: 丙 });
    expect(b.place).toEqual(a.place);
  });
});
