/**
 * AC-ORG-41（F-036 S3′）：迟到调动落地时，组织调整上的派生序列按 §6.5.3 锚点规则重建。
 * 来源三组：职务带出、职位同步、“职务不变职位变了”，每组后面都跟一条 F-007 记录；U8 甲的成对夹具（DEC-945）。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { sequenceScene, skippedOf } from './AC-ORG-41-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const ACTUAL = '2026-10-10';

describe('AC-ORG-41 职务带出序列：同一夹具的两种配置改动时点（U8 甲）', () => {
  it('夹具一：序列 1→2 在落地之前生效（晚于 d、不晚于 a）：O 的序列取重建当刻的序列 2，追加 (post-sequence, Y) 锚点', async () => {
    const s = await sequenceScene(database().db, `f036-s3p-u8-one-${uniqueSuffix()}`, 'post');
    const { b, c } = s.sequences;
    // 同步行：O 当前序列是 B（来自 (post-sequence, X) 的同步）。
    expect((await s.originsOf(s.o.id, 'preset:sequenceId')).at(-1)).toMatchObject({
      kind: 'sequence-sync',
      rule: 'post-sequence',
      ref: s.postX.id,
      value: b.id,
    });
    await s.changeSequence('posts', s.postY.id, c.id, '2026-10-08');
    await s.editHire({ postId: s.postY.id });
    expect((await s.read(s.hire)).fields).toMatchObject({ postId: s.postY.id, sequenceId: b.id });
    expect((await s.read(s.o.id)).fields).toMatchObject({ postId: s.postX.id, sequenceId: b.id });

    expect(await s.run(ACTUAL)).toMatchObject({ failed: [], errors: [] });
    expect(await s.read(s.late.id)).toMatchObject({ effectiveDate: ACTUAL });
    for (const id of [s.o.id, s.o2.id]) {
      expect.soft((await s.read(id)).fields, id).toMatchObject({ postId: s.postY.id, sequenceId: c.id });
      // 旧锚点 (post-sequence, X) 留在账上不动，新增一条 Y 的锚点；Y 的序列取 a 当天的配置（序列 2）。
      expect
        .soft((await s.originsOf(id, 'preset:sequenceId')).at(-1), id)
        .toEqual({ kind: 'derive', rule: 'post-sequence', ref: s.postY.id, value: c.id });
    }
    expect((await s.read(s.late.id)).fields.sequenceId).toBe(c.id);
    // H 自己的序列是它当时的序列 1。
    expect((await s.read(s.hire)).fields).toMatchObject({ postId: s.postY.id, sequenceId: b.id });
  });

  it('夹具二：序列 1→2 在落地之后才生效：O 的序列仍取落地时的序列 1，值不变也追加 (post-sequence, Y) 锚点', async () => {
    const s = await sequenceScene(database().db, `f036-s3p-u8-two-${uniqueSuffix()}`, 'post');
    const { b, c } = s.sequences;
    await s.editHire({ postId: s.postY.id });
    expect(await s.run(ACTUAL)).toMatchObject({ failed: [], errors: [] });
    await s.changeSequence('posts', s.postY.id, c.id, ACTUAL);
    for (const id of [s.o.id, s.o2.id]) {
      expect.soft((await s.read(id)).fields, id).toMatchObject({ postId: s.postY.id, sequenceId: b.id });
      expect
        .soft((await s.originsOf(id, 'preset:sequenceId')).at(-1), id)
        .toEqual({ kind: 'derive', rule: 'post-sequence', ref: s.postY.id, value: b.id });
    }
    expect((await s.read(s.hire)).fields).toMatchObject({ postId: s.postY.id, sequenceId: b.id });
  });
});

describe('AC-ORG-41 职位同步序列与“职务不变、职位变了”', () => {
  it.each(['position', 'post-then-position'] as const)(
    '来源 %s：HR 把历史记录的职位改成 P2，O 的序列取 P2 当天的序列，只追加 (position-sequence, P2) 锚点',
    async (source) => {
      const s = await sequenceScene(database().db, `f036-s3p-${source}-${uniqueSuffix()}`, source);
      const { d } = s.sequences;
      const before = (await s.originsOf(s.o.id, 'preset:sequenceId')).filter(({ rule }) => rule === 'post-sequence');
      expect((await s.originsOf(s.o.id, 'preset:sequenceId')).at(-1)).toMatchObject({
        kind: 'sequence-sync',
        rule: 'position-sequence',
        ref: s.positionP1.id,
      });
      await s.editHire({ positionId: s.positionP2.id });

      expect(await s.run(ACTUAL)).toMatchObject({ failed: [], errors: [] });
      for (const id of [s.o.id, s.o2.id]) {
        expect.soft((await s.read(id)).fields, id).toMatchObject({
          postId: s.postX.id,
          positionId: s.positionP2.id,
          sequenceId: d.id,
        });
        const origins = await s.originsOf(id, 'preset:sequenceId');
        expect
          .soft(origins.at(-1), id)
          .toEqual({ kind: 'derive', rule: 'position-sequence', ref: s.positionP2.id, value: d.id });
        // 不用别的规则的锚点：职务 X 的锚点一条没动，也没有新增职务规则的行。
        expect
          .soft(
            origins.filter(({ rule }) => rule === 'post-sequence'),
            id,
          )
          .toHaveLength(before.length);
      }
    },
  );
});

describe('AC-ORG-41 不重新取值的情形', () => {
  it('引用没变、配置中途改了：值不变，不追加锚点，O 的载荷版本与来源行零写入', async () => {
    const s = await sequenceScene(database().db, `f036-s3p-unchanged-${uniqueSuffix()}`, 'post');
    const { b, c } = s.sequences;
    await s.changeSequence('posts', s.postX.id, c.id, '2026-10-08');
    const before = await s.counts(s.o.id);
    const originsBefore = await s.originsOf(s.o.id, 'preset:sequenceId');
    const o2Before = await s.originsOf(s.o2.id, 'preset:sequenceId');
    expect(await s.run(ACTUAL)).toMatchObject({ failed: [], errors: [] });
    expect((await s.read(s.o.id)).fields).toMatchObject({ postId: s.postX.id, sequenceId: b.id });
    expect(await s.originsOf(s.o.id, 'preset:sequenceId')).toEqual(originsBefore);
    expect(await s.originsOf(s.o2.id, 'preset:sequenceId')).toEqual(o2Before);
    const after = await s.counts(s.o.id);
    expect(after.versions).toBe(before.versions);
    expect(after.origins).toBe(before.origins);
    // 只多了 L 自己的一条零命中迟到命令。
    expect(after.commands).toBe(before.commands + 1);
  });

  it('重建当刻读到的序列在 O 的生效日还不可用：序列保持原值，不记锚点，审计记 skipped', async () => {
    const s = await sequenceScene(database().db, `f036-s3p-unavailable-${uniqueSuffix()}`, 'post');
    const { b } = s.sequences;
    // 序列 E 10-09 才启用，晚于 O 的生效日 10-07、不晚于落地日 10-10。
    const e = await s.w.job('sequences', '序列 E', { startDate: '2026-10-09' });
    await s.changeSequence('posts', s.postY.id, e.id, '2026-10-09');
    await s.editHire({ postId: s.postY.id });
    const originsBefore = await s.originsOf(s.o.id, 'preset:sequenceId');
    expect(await s.run(ACTUAL)).toMatchObject({ failed: [], errors: [] });
    expect((await s.read(s.o.id)).fields).toMatchObject({ postId: s.postY.id, sequenceId: b.id });
    expect(await s.originsOf(s.o.id, 'preset:sequenceId')).toEqual(originsBefore);
    expect(await skippedOf(database().db, s.w.tenant.id, s.o.id)).toEqual([
      { field: 'sequenceId', reason: 'REFERENCE_UNAVAILABLE' },
    ]);
  });
});
