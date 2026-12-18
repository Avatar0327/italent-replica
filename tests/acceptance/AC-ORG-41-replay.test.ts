/**
 * AC-ORG-41（F-036 S4′）：引用经传播命令改变时，重建重放命令后序列沿用传播当时写下的锚点（§6.5.3）。
 * 夹具同 S3′：L 计划日 10-05、O 生效日 10-07、O2 生效日 10-11、执行日 a=10-10；
 * 区别是 HR 在 10-04 改 H（当前记录）的职务，经传播命令带到 O、O2，而不是改历史记录。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { sequenceScene } from './AC-ORG-41-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

type Scene = Awaited<ReturnType<typeof sequenceScene>>;

const lastRow = async (s: Scene, id: string) => (await s.originsOf(id, 'preset:sequenceId')).at(-1);

async function expectLanded(s: Scene) {
  expect(await s.run('2026-10-10')).toMatchObject({ failed: [], errors: [] });
  const landed = (await (await s.w.request('GET', `/businesses/${s.late.id}`)).json()) as { status: string };
  expect(landed, 'L 在执行日落地').toMatchObject({ status: 'effective' });
}

describe('AC-ORG-41 引用经传播命令改变', () => {
  it('命令记下的派生值恰好等于 O 旧序列、但传播当时没写锚点：重放首次改变职务，按落地当日读 Y 的配置并追加锚点', async () => {
    const s = await sequenceScene(database().db, `f036-s4p-nopost-${uniqueSuffix()}`, 'post', { lateKeepsPost: true });
    const { b, c } = s.sequences;
    // 职务 Y 与 X 的序列同为 B：命令只带职务，O、O2 的序列还是 B，没有 (post-sequence, Y) 的锚点。
    await s.editHireAt('2026-10-04', { postId: s.postY.id });
    await s.changeSequence('posts', s.postY.id, c.id, '2026-10-08');
    for (const id of [s.o.id, s.o2.id]) {
      expect((await s.read(id)).fields, '夹具：传播带来职务 Y，序列仍是 B').toMatchObject({
        postId: s.postY.id,
        sequenceId: b.id,
      });
      expect(
        (await s.originsOf(id, 'preset:sequenceId')).filter(({ ref }) => ref === s.postY.id),
        '夹具：没有 Y 的锚点',
      ).toEqual([]);
    }

    await expectLanded(s);
    for (const id of [s.o.id, s.o2.id]) {
      expect.soft((await s.read(id)).fields, id).toMatchObject({ postId: s.postY.id, sequenceId: c.id });
      expect.soft(await lastRow(s, id), id).toEqual({
        kind: 'derive',
        rule: 'post-sequence',
        ref: s.postY.id,
        value: c.id,
      });
    }
  });

  it('职位经传播改成 P2、传播当时没写锚点：重放首次改变职位，按落地当日读 P2 的序列并追加锚点', async () => {
    const s = await sequenceScene(database().db, `f036-s4p-nopos-${uniqueSuffix()}`, 'position', {
      lateKeepsPosition: true,
    });
    const { b, c } = s.sequences;
    await s.changeSequence('positions', s.positionP2.id, b.id, '2026-10-03');
    await s.editHireAt('2026-10-04', { positionId: s.positionP2.id });
    await s.changeSequence('positions', s.positionP2.id, c.id, '2026-10-08');
    for (const id of [s.o.id, s.o2.id]) {
      expect((await s.read(id)).fields, '夹具：传播带来职位 P2，序列仍是 B').toMatchObject({
        positionId: s.positionP2.id,
        sequenceId: b.id,
      });
    }

    await expectLanded(s);
    for (const id of [s.o.id, s.o2.id]) {
      expect.soft((await s.read(id)).fields, id).toMatchObject({ positionId: s.positionP2.id, sequenceId: c.id });
      expect.soft(await lastRow(s, id), id).toEqual({
        kind: 'derive',
        rule: 'position-sequence',
        ref: s.positionP2.id,
        value: c.id,
      });
    }
  });
});
