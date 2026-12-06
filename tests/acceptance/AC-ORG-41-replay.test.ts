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

describe('AC-ORG-41 引用经传播命令改变', () => {
  it('职务经传播改成 Y：重放后 O、O2 仍是 Y，序列沿用传播当时的锚点，不按落地当日重取', async () => {
    const s = await sequenceScene(database().db, `f036-s4p-ref-${uniqueSuffix()}`, 'post');
    const { b, c } = s.sequences;
    // HR 改 H：L（计划日 10-05）还在未来，H 是当前记录，O、O2 是未来记录，所以向后传播。
    s.w.setNow('2026-10-04T01:00:00Z');
    const loaded = await s.w.request('GET', `/businesses/${s.hire}`);
    const { revision: ifMatch } = (await loaded.json()) as { revision: number };
    const edited = await s.w.request('PATCH', `/records/${s.hire}`, {
      ifMatch,
      body: { fields: { postId: s.postY.id } },
    });
    expect(edited.status, await edited.clone().text()).toBe(200);
    // 序列 Y 在 10-08 改成 C：传播当时序列是 B，落地当日（10-10）重取就是 C。
    await s.changeSequence('posts', s.postY.id, c.id, '2026-10-08');
    for (const id of [s.o.id, s.o2.id]) {
      expect((await s.read(id)).fields, '夹具：传播已把职务带到 O、O2').toMatchObject({
        postId: s.postY.id,
        sequenceId: b.id,
      });
    }
    const before = await Promise.all([s.o.id, s.o2.id].map((id) => s.originsOf(id, 'preset:sequenceId')));

    const ran = await s.run('2026-10-10');
    expect(ran).toMatchObject({ failed: [], errors: [] });
    const landed = (await (await s.w.request('GET', `/businesses/${s.late.id}`)).json()) as {
      status: string;
      effectiveDate: string;
    };
    expect(landed, 'L 在执行日落地').toMatchObject({ status: 'effective', effectiveDate: '2026-10-10' });
    for (const id of [s.o.id, s.o2.id]) {
      expect.soft((await s.read(id)).fields, id).toMatchObject({ postId: s.postY.id, sequenceId: b.id });
    }
    // 引用没变（重放后仍是 Y）：锚点保留，不追加新的 derive 行。
    const after = await Promise.all([s.o.id, s.o2.id].map((id) => s.originsOf(id, 'preset:sequenceId')));
    expect(after.map((rows) => rows.at(-1))).toEqual(before.map((rows) => rows.at(-1)));
  });
});
