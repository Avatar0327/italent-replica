/**
 * AC-ORG-41（F-036 S6′，设计 §6.3、§6.5.3、§6.8）：同周期两笔迟到分两轮重建，两轮之间改职务的序列配置。
 * 夹具同 AC-ORG-41.test.ts（L 计划日 10-05 直接调动，O 生效日 10-07，O2 生效日 10-11，执行日 10-10）。
 * 第二笔迟到 L2（计划日 10-06，职务 Y）是申请单，由审批入口落地：它在定时任务（第一轮）之后、配置变更之后批准，
 * 才能把两轮的重建分开观察。在途申请不是前驱（§6.3），所以第一轮 O 读到的前驱只有入职记录。
 */
import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { installApprovalFallbacks } from './AC-APV-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { sequenceScene, type SequenceScene } from './AC-ORG-41-support.js';
import { trustedRebuildActor } from './AC-TRF-activation-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const ACTUAL = '2026-10-10';

/** 第二笔迟到：提交后留在审批中（不是前驱、不动时间轴），批准时才落地。 */
async function inFlightSecond(s: SequenceScene) {
  await installApprovalFallbacks(database().db, s.w.tenant.id, s.w.user.id);
  const draft = await s.w.business(
    s.person.id,
    {
      kind: 'transfer',
      mode: 'application',
      effectiveDate: '2026-10-06',
      fields: { place: '第二笔地点', postId: s.postX.id },
    },
    (await s.w.getEmployee(s.person.id)).revision,
  );
  const submitted = await s.w.request('POST', `/businesses/${draft.id}/submit`, {
    ifMatch: draft.revision,
    body: {},
  });
  expect(submitted.status, await submitted.clone().text()).toBe(200);
  return (await submitted.json()) as { id: string };
}

/** 审批最后节点通过：走可信端口，迟到重建在同一事务里落地。 */
async function approve(s: SequenceScene, id: string, at: string) {
  const service = await import('../../apps/api/src/modules/employment/transitions.js');
  const current = (await (await s.w.request('GET', `/businesses/${id}`)).json()) as { revision: number };
  const result = await service.runEmploymentTransition(
    database().db,
    {
      tenantId: s.w.tenant.id,
      userId: s.w.user.id,
      timezone: s.w.tenant.timezone,
      now: new Date(at),
      commandId: randomUUID(),
      expectedRevision: current.revision,
    },
    { id, action: 'approve', approvalRebuildActor: async () => trustedRebuildActor },
  );
  expect(result.status).toBe(200);
}

/** O 的载荷版本数与全部来源行数（第二轮不该再追加）。 */
function footprint(s: SequenceScene, id: string) {
  return withTenant(database().db, s.w.tenant.id, async (tx) => {
    const [row] = resultRows<{ versions: string; origins: string }>(
      await tx.execute(sql`SELECT
        (SELECT count(*) FROM employment_payload_versions WHERE tenant_id=${s.w.tenant.id} AND business_id=${id})
          AS versions,
        (SELECT count(*) FROM employment_field_origins WHERE tenant_id=${s.w.tenant.id} AND business_id=${id})
          AS origins`),
    );
    return { versions: Number(row!.versions), origins: Number(row!.origins) };
  });
}

describe('AC-ORG-41 第二笔迟到在两轮之间改配置之后落地', () => {
  it('往返 A→B→A 逐次可见；两轮之间 X 的配置改了，第二轮不读新配置，O 的值、载荷版本数、来源行数与第一轮之后一致', async () => {
    const s = await sequenceScene(database().db, `f036-s6p-41-rounds-${uniqueSuffix()}`, 'post', {
      lateFields: ({ postY }) => ({ postId: postY }),
    });
    const { c, d } = s.sequences;
    await s.changeSequence('posts', s.postY.id, c.id, '2026-10-04');
    const second = await inFlightSecond(s);
    const at = async () => {
      const fields = (await s.read(s.o.id)).fields;
      return { post: fields.postId, sequence: fields.sequenceId };
    };
    const hire = (await s.read(s.hire)).fields;
    // 逐步观察 O 的（职务、序列）：B（L 落地前，按计划日向后更新，职务 Y、落地前 Y 的序列 B；之后改成 C 不追溯）→ A（第一轮，回到入职记录的 X 与序列 A）
    // → 第二轮之后仍是 A；每一步都写明具体值，不只比“与上一步相同”。
    expect(await at()).toEqual({ post: s.postY.id, sequence: s.sequences.b.id });
    // 第一轮：定时任务落地 L（实际执行日 10-10）；O 在 L 之前生效，回到入职记录的职务 X 与序列（A）。
    // L2 只是审批中的申请，不是前驱（§6.3）。
    expect(await s.run(ACTUAL)).toMatchObject({ failed: [], errors: [] });
    const first = {
      ...(await at()),
      ...(await footprint(s, s.o.id)),
      rows: await s.originsOf(s.o.id, 'preset:sequenceId'),
    };
    expect(first).toMatchObject({ post: s.postX.id, sequence: hire.sequenceId });
    expect(first.sequence).toBe(s.sequences.a.id);
    // 两轮之间：职务 X 的序列配置改成 D（10-08 起，早于第二轮执行时刻）。重读配置的实现会让 O 取 D。
    await s.changeSequence('posts', s.postX.id, d.id, '2026-10-08');
    await approve(s, second.id, `${ACTUAL}T02:00:00Z`);
    // 第二轮确实发生：L2 真的批准并落地（不是内存里跳过）；它的职务继承前驱 L 的 Y，序列取第二轮此刻 Y 的配置 C，
    // 与 O 的 X / A 分开固定（两轮的快照各自可见）。
    const landed = (await (await s.w.request('GET', `/businesses/${second.id}`)).json()) as {
      status: string;
      fields: Record<string, unknown>;
    };
    expect(landed.status).toBe('effective');
    expect(landed.fields).toMatchObject({ place: '第二笔地点', postId: s.postY.id, sequenceId: s.sequences.c.id });
    // 第二轮之后 O 仍是 X 与第一轮的序列 A，没有新载荷版本、没有新来源行，也没取到 D。
    expect(await at()).toEqual({ post: s.postX.id, sequence: s.sequences.a.id });
    expect(first.sequence).not.toBe(d.id);
    expect(await s.originsOf(s.o.id, 'preset:sequenceId')).toEqual(first.rows);
    expect(await footprint(s, s.o.id)).toEqual({ versions: first.versions, origins: first.origins });
  });
});

describe('AC-ORG-41 交换第二笔迟到与定时任务的先后：派生结果相同', () => {
  // 同一文件里每个场景单独成 it，结果留在 Map 里比对。
  const results = new Map<string, unknown>();

  /** L2 先批准（等待生效）再由定时任务一并落地，或定时任务先落地 L、L2 之后批准；两轮之间配置都不动。 */
  async function derivedAfter(order: 'sweep-first' | 'approve-first') {
    const s = await sequenceScene(database().db, `f036-s6p-41-swap-${order}-${uniqueSuffix()}`, 'post', {
      lateFields: ({ postY }) => ({ postId: postY }),
    });
    await s.changeSequence('posts', s.postY.id, s.sequences.c.id, '2026-10-04');
    const second = await inFlightSecond(s);
    if (order === 'approve-first') await approve(s, second.id, '2026-10-01T04:00:00Z');
    expect(await s.run(ACTUAL)).toMatchObject({ failed: [], errors: [] });
    if (order === 'sweep-first') await approve(s, second.id, `${ACTUAL}T02:00:00Z`);
    const names = new Map([
      [s.postX.id, 'X'],
      [s.postY.id, 'Y'],
      ...Object.entries(s.sequences).map(([name, { id }]) => [id, name] as const),
    ]);
    const label = (value: unknown) => (typeof value === 'string' ? (names.get(value) ?? value) : value);
    const rows = (await s.originsOf(s.o.id, 'preset:sequenceId')).map(({ kind, rule, ref, value }) => ({
      kind,
      rule,
      ref: label(ref),
      value: label(value),
    }));
    const fields = (await s.read(s.o.id)).fields;
    return { post: label(fields.postId), sequence: label(fields.sequenceId), rows };
  }

  it.each(['sweep-first', 'approve-first'] as const)('顺序 %s：O 的职务、序列与序列来源行', async (order) => {
    results.set(order, await derivedAfter(order));
    expect(results.get(order)).toMatchObject({ post: 'X' });
  });

  it('两种先后下 O 的派生结果逐项相同', () => {
    expect(results.get('approve-first')).toEqual(results.get('sweep-first'));
  });
});
