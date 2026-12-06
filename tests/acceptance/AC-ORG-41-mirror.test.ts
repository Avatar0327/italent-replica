/**
 * AC-ORG-41（F-036 S4′ 第 4 轮）：来源在重建集合里时，命令的“变动前”按发令那一版折叠有效来源还原（§6.5.2 镜像）。
 * 夹具同序列夹具：H 入职；L 计划日 10-05、10-10 迟到落地；O（10-07）与 O2（10-11）由组织改名联动生成。
 * HR 在 10-08 改 O（当时的当前记录），命令向后传播给 O2；L 落地时 O 在重建集合里。
 */
import { sql, withTenant } from '@italent/db';
import { effectiveOrigin, foldFieldOrigins, type FieldOriginKind } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { loadReplayCommands } from '../../apps/api/src/modules/employment/late-rebuild-commands.js';
import type { EmploymentContext } from '../../apps/api/src/modules/employment/types.js';
import { sequenceScene, type SequenceScene } from './AC-ORG-41-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

/** 字段折叠后的有效来源（生产折叠函数）。 */
async function effectiveWriter(s: SequenceScene, id: string, field: string) {
  const rows = await withTenant(database().db, s.w.tenant.id, async (tx) =>
    resultRows<{ seq: string; kind: FieldOriginKind; value: unknown; refSeq: string | null; reason: string | null }>(
      await tx.execute(sql`SELECT seq::text AS seq, origin_kind AS kind, value, ref_seq::text AS "refSeq", reason
        FROM employment_field_origins WHERE tenant_id=${s.w.tenant.id} AND business_id=${id} AND field_code=${field}`),
    ),
  );
  return effectiveOrigin(
    foldFieldOrigins(
      rows.map((row) => ({
        seq: BigInt(row.seq),
        fieldCode: field,
        originKind: row.kind,
        value: row.value,
        refSeq: row.refSeq === null ? null : BigInt(row.refSeq),
        reason: row.reason,
      })),
    ).get(field),
  ).lastWriter;
}

/** HR 在 10-08 改 O（此时 O 是当前记录，O2 是未来记录，所以登记向后传播命令）。 */
async function editO(s: SequenceScene, fields: Record<string, unknown>) {
  s.w.setNow('2026-10-08T01:00:00Z');
  const loaded = await s.w.request('GET', `/businesses/${s.o.id}`);
  const { revision: ifMatch } = (await loaded.json()) as { revision: number };
  const edited = await s.w.request('PATCH', `/records/${s.o.id}`, { ifMatch, body: { fields } });
  expect(edited.status, await edited.clone().text()).toBe(200);
}

describe('AC-ORG-41 镜像按发令版本折叠：来源自己的派生值不是前驱值', () => {
  it('O 发令前的序列是自己命中同步锚点的值（sequence-sync）：O2 重放时“变动前”仍是该值，替换不被漏掉', async () => {
    const s = await sequenceScene(database().db, `f036-s4p-mirror-${uniqueSuffix()}`, 'post');
    const { c } = s.sequences;
    const syncRow = (await s.originsOf(s.o.id, 'preset:sequenceId')).at(-1);
    expect(syncRow, '夹具：O 发令前的序列来自同步锚点').toMatchObject({ kind: 'sequence-sync' });
    await editO(s, { sequenceId: c.id });
    expect((await s.read(s.o2.id)).fields, '夹具：命令已传播给 O2').toMatchObject({ sequenceId: c.id });

    expect(await s.run('2026-10-10')).toMatchObject({ failed: [], errors: [] });
    // L 的序列是自己的同步锚点值，正是 O 发令前的值：命令命中，O2 仍取 HR 在 O 上改成的序列。
    expect((await s.read(s.late.id)).fields.sequenceId).toBe(syncRow!.value);
    expect((await s.read(s.o2.id)).fields).toMatchObject({ sequenceId: c.id });
    // 命令命中后沿用库中同一条传播结果：折叠后的有效来源仍是 O 的向后传播，没被撤回。
    expect(await effectiveWriter(s, s.o2.id, 'preset:sequenceId')).toMatchObject({
      originKind: 'forward-update',
      value: c.id,
    });
  });
});

describe('AC-ORG-41 命令逐版判定镜像：每条命令、每个字段各自看发令那一版的有效来源', () => {
  it('同一来源按时间连发三条命令：复制前驱的字段镜像，人工确认过的字段不镜像，顺序不影响判定', async () => {
    const s = await sequenceScene(database().db, `f036-s4p-flags-${uniqueSuffix()}`, 'post', { hirePlace: '初始地点' });
    // 第 1 条改工作地（前一条来源是复制 H），第 2 条再改工作地（前一条来源是第 1 条的 HR 编辑），第 3 条改用工形式（复制）。
    await editO(s, { place: '地点一' });
    await editO(s, { place: '地点二' });
    await editO(s, { employmentForm: 'regular' });

    const { w } = s;
    const db = database().db;
    const flags = await withTenant(db, w.tenant.id, async (tx) => {
      const points = resultRows<{ id: string; date: string; order: number; cycle: string }>(
        await tx.execute(sql`SELECT record_id AS id, start_date::text AS date, sort_order AS "order", staff_id AS cycle
          FROM employment_timeline WHERE tenant_id=${w.tenant.id} AND employee_id=${s.person.id}
          AND record_id = ANY(${`{${s.o.id},${s.o2.id}}`}::uuid[]) ORDER BY start_date, sort_order`),
      );
      const context = {
        tenantId: w.tenant.id,
        userId: w.user.id,
        timezone: w.tenant.timezone,
        now: new Date('2026-10-10T01:00:00Z'),
        commandId: randomUUID(),
        expectedRevision: 0,
      } satisfies EmploymentContext;
      return loadReplayCommands(
        tx,
        context,
        s.person.id,
        s.late.id,
        points[0]!.cycle,
        points.map(({ id, date, order }) => ({ id, date, order })),
      );
    });
    const fromO = flags!.get(s.o2.id)!.forward.filter(({ sourceId }) => sourceId === s.o.id);
    const place = (change: { field: string }) => change.field === 'preset:place';
    expect(
      fromO.flatMap(({ changes }) => changes.map(({ field, fromStart }) => `${field}:${fromStart}`)),
      '三条命令按序：镜像 / 不镜像 / 镜像',
    ).toEqual(['preset:place:true', 'preset:place:false', 'preset:employmentForm:true']);
    expect(fromO.flatMap(({ changes }) => changes).filter(place)).toHaveLength(2);
  });
});
