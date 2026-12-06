/**
 * AC-ORG-41（F-036 S3′）：迟到调动落地时，组织调整上的派生序列按 §6.5.3 锚点规则重建。
 * 来源三组：职务带出、职位同步、“职务不变职位变了”，每组后面都跟一条 F-007 记录；U8 甲的成对夹具（DEC-945）。
 */
import type { Db } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { sequenceScene, skippedOf } from './AC-ORG-41-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const ACTUAL = '2026-10-10';

/** 取 drizzle SQL 对象里的静态文本与参数值，用来认出“按某个对象 id 读职务配置”的语句。 */
function textOf(node: unknown): string {
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  const chunk = node as { queryChunks?: unknown[]; value?: unknown };
  if (chunk.queryChunks) return textOf(chunk.queryChunks);
  return Array.isArray(chunk.value) ? chunk.value.join('') : typeof chunk.value === 'string' ? chunk.value : '';
}

/** 包一层库连接：数事务里同时提到 needles 全部片段的查询语句条数（只数读职务 / 职位当前版本的查询，不数审计里按名称取职务名的查询）。 */
function statementCounter(db: Db, needles: readonly string[]) {
  let count = 0;
  const wrapTx = <T extends object>(tx: T): T =>
    new Proxy(tx, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        // 保存点事务（tx.transaction）里的语句也要数。
        if (key === 'transaction')
          return (run: (inner: object) => unknown, ...rest: unknown[]) =>
            value.call(target, (inner: object) => run(wrapTx(inner)), ...rest);
        if (key !== 'execute') return value.bind(target);
        return (statement: unknown, ...rest: unknown[]) => {
          const text = textOf(statement).toLowerCase();
          if (needles.every((needle) => text.includes(needle.toLowerCase()))) count += 1;
          return value.call(target, statement, ...rest);
        };
      },
    });
  const counted = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (key !== 'transaction') return value.bind(target);
      return (run: (tx: object) => unknown, ...rest: unknown[]) =>
        value.call(target, (tx: object) => run(wrapTx(tx)), ...rest);
    },
  });
  return { db: counted, count: () => count };
}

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
    // L 自己也换了引用：它从 O 继承职务 Y，按同一锚点规则取 a 当天的序列 2，并追加 (post-sequence, Y) 锚点（§6.5.1、§6.5.3）。
    expect((await s.read(s.late.id)).fields).toMatchObject({ postId: s.postY.id, sequenceId: c.id });
    expect((await s.originsOf(s.late.id, 'preset:sequenceId')).at(-1)).toEqual({
      kind: 'derive',
      rule: 'post-sequence',
      ref: s.postY.id,
      value: c.id,
    });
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
    // L 同样按落地当刻的配置取序列 1，并追加锚点。
    expect((await s.read(s.late.id)).fields).toMatchObject({ postId: s.postY.id, sequenceId: b.id });
    expect((await s.originsOf(s.late.id, 'preset:sequenceId')).at(-1)).toEqual({
      kind: 'derive',
      rule: 'post-sequence',
      ref: s.postY.id,
      value: b.id,
    });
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

describe('AC-ORG-41 新职位的序列：明确为空与取不到版本是两回事（§6.5.3）', () => {
  it('新职位 P2 的序列在 a 之前清空：读到有效的 P2 版本且序列明确为空 → O、L 写空，并追加 (position-sequence, P2) 的空值锚点', async () => {
    const s = await sequenceScene(database().db, `f036-s3p-null-sequence-${uniqueSuffix()}`, 'position');
    await s.changeSequence('positions', s.positionP2.id, null, '2026-10-08');
    await s.editHire({ positionId: s.positionP2.id });

    expect(await s.run(ACTUAL)).toMatchObject({ failed: [], errors: [] });
    for (const id of [s.o.id, s.o2.id, s.late.id]) {
      expect.soft((await s.read(id)).fields, id).toMatchObject({ positionId: s.positionP2.id, sequenceId: null });
      expect
        .soft((await s.originsOf(id, 'preset:sequenceId')).at(-1), id)
        .toEqual({ kind: 'derive', rule: 'position-sequence', ref: s.positionP2.id, value: null });
    }
  });

  it('新职位 P2 在 a 之前已停用、取不到版本（L 显式保留原职位，不引用 P2）：规则没有产出，O 的序列保持原值，不追加锚点', async () => {
    const s = await sequenceScene(database().db, `f036-s3p-missing-position-${uniqueSuffix()}`, 'position', {
      lateKeepsPosition: true,
    });
    await s.patchJob('positions', s.positionP2.id, { effectiveDate: '2026-10-08', enabled: false });
    await s.editHire({ positionId: s.positionP2.id });
    const sequenceBefore = (await s.read(s.o.id)).fields.sequenceId;
    const originsBefore = await s.originsOf(s.o.id, 'preset:sequenceId');

    expect(await s.run(ACTUAL)).toMatchObject({ failed: [], errors: [] });
    expect((await s.read(s.o.id)).fields).toMatchObject({ positionId: s.positionP2.id, sequenceId: sequenceBefore });
    expect(await s.originsOf(s.o.id, 'preset:sequenceId')).toEqual(originsBefore);
  });
});

describe('AC-ORG-41 不重新取值的情形', () => {
  it('引用没变、配置中途改了：序列值不变，序列字段上不追加锚点也不追加来源行', async () => {
    const s = await sequenceScene(database().db, `f036-s3p-unchanged-${uniqueSuffix()}`, 'post');
    const { b, c } = s.sequences;
    await s.changeSequence('posts', s.postX.id, c.id, '2026-10-08');
    const originsBefore = await s.originsOf(s.o.id, 'preset:sequenceId');
    const o2Before = await s.originsOf(s.o2.id, 'preset:sequenceId');
    expect(await s.run(ACTUAL)).toMatchObject({ failed: [], errors: [] });
    expect((await s.read(s.o.id)).fields).toMatchObject({ postId: s.postX.id, sequenceId: b.id });
    expect(await s.originsOf(s.o.id, 'preset:sequenceId')).toEqual(originsBefore);
    expect(await s.originsOf(s.o2.id, 'preset:sequenceId')).toEqual(o2Before);
    // 序列字段零写入：没有锚点、没有序列相关来源行；O 的其他字段因 L 挪到它之后而改依据，不在本断言范围。
    expect((await s.originsOf(s.o.id, 'preset:sequenceId')).filter(({ kind }) => kind === 'derive')).toEqual([]);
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

describe('AC-ORG-41 同一次重建里同一 (规则, 引用) 只读一次配置（§6.3）', () => {
  it('O、O2、L 都要按职务 Y 取序列：重建当刻的职务 Y 配置只读一次；每条记录各自的锚点查询不省', async () => {
    const s = await sequenceScene(database().db, `f036-s3p-config-once-${uniqueSuffix()}`, 'post');
    await s.changeSequence('posts', s.postY.id, s.sequences.c.id, '2026-10-08');
    await s.editHire({ postId: s.postY.id });
    const reads = statementCounter(database().db, ['o.revision', 'job_post_versions', s.postY.id, 'version_no desc']);

    expect(await s.run(ACTUAL, reads.db)).toMatchObject({ failed: [], errors: [] });
    for (const id of [s.o.id, s.o2.id, s.late.id])
      expect.soft((await s.read(id)).fields, id).toMatchObject({ postId: s.postY.id, sequenceId: s.sequences.c.id });
    // 4 = 重建里职务 Y 的配置 1 次 + O、O2 目标级可用性判断各 1 次（按各自生效日，不属于配置读取）+ L 的落地校验 1 次；
    // 不缓存时 O、O2、L 各读一次配置，共 6。
    expect(reads.count()).toBe(4);
  });
});
