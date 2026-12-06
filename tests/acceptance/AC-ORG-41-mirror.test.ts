/**
 * AC-ORG-41（F-036 S4′ 第 4 轮）：来源在重建集合里时，命令的“变动前”按发令那一版折叠有效来源还原（§6.5.2 镜像）。
 * 夹具同序列夹具：H 入职；L 计划日 10-05、10-10 迟到落地；O（10-07）与 O2（10-11）由组织改名联动生成。
 * HR 在 10-08 改 O（当时的当前记录），命令向后传播给 O2；L 落地时 O 在重建集合里。
 */
import { sql, withTenant } from '@italent/db';
import { effectiveOrigin, foldFieldOrigins, type FieldOriginKind } from '@italent/domain';
import type * as Domain from '@italent/domain';
import type * as RecordStore from '../../apps/api/src/modules/employment/record-store.js';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { loadReplayCommands } from '../../apps/api/src/modules/employment/late-rebuild-commands.js';
import type { EmploymentContext } from '../../apps/api/src/modules/employment/types.js';
import { sequenceScene, type SequenceScene } from './AC-ORG-41-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

// 折叠读量计数：生产折叠函数（以及增量折叠器，若有）一共消费了多少条来源行。
const folded = vi.hoisted(() => ({ rows: 0 }));
vi.mock('@italent/domain', async (importOriginal) => {
  const domain = await importOriginal<typeof Domain>();
  const reducer = (domain as { createOriginFold?: () => { add: (row: never) => unknown } }).createOriginFold;
  return {
    ...domain,
    foldFieldOrigins: ((rows) => {
      folded.rows += rows.length;
      return domain.foldFieldOrigins(rows);
    }) as typeof domain.foldFieldOrigins,
    ...(reducer && {
      createOriginFold: () => {
        const fold = reducer();
        const add = fold.add.bind(fold);
        return {
          ...fold,
          add: (row: never) => {
            folded.rows += 1;
            return add(row);
          },
        };
      },
    }),
  };
});

// 分组访问量计数：包住 `rowsOf` 返回的数组，数元素下标的读取次数（单遍分组每行读一次；循环内 filter 每个键都重读整份）。
const reads = vi.hoisted(() => ({ results: [] as { length: number; gets: number; sample: unknown }[] }));
vi.mock('../../apps/api/src/modules/employment/record-store.js', async (importOriginal) => {
  const store = await importOriginal<typeof RecordStore>();
  return {
    ...store,
    rowsOf: ((result: never) => {
      const rows = store.rowsOf(result) as unknown[];
      if (!Array.isArray(rows)) return rows;
      const seen = { length: rows.length, gets: 0, sample: rows[0] };
      reads.results.push(seen);
      return new Proxy(rows, {
        get: (target, prop, receiver) => {
          if (typeof prop === 'string' && /^\d+$/.test(prop)) seen.gets += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
    }) as typeof store.rowsOf,
  };
});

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
  // L 落地后在 O 之后（时间轴 H、O、L、O2）：O 的前驱由 L 换成 H，O2 的前驱由 O 换成 L。
  // O 上两条命令性质相反：工作地发令前是复制 L（要镜像成 H 的值），序列发令前是自己命中的同步锚点（保持原前值）。
  // 两种顺序各跑一遍：只按第一条判，或完全不镜像，都会在其中一个字段上错。
  it.each([{ order: ['place', 'sequence'] as const }, { order: ['sequence', 'place'] as const }])(
    'AC-ORG-41 O 发令 $order：序列保持锚点、工作地镜像，O2 各取各的',
    async ({ order }) => {
      const s = await sequenceScene(database().db, `f036-s4p-mirror-${uniqueSuffix()}`, 'post', {
        hirePlace: '初始地点',
      });
      const { c, d } = s.sequences;
      const syncRow = (await s.originsOf(s.o.id, 'preset:sequenceId')).at(-1);
      expect(syncRow, '夹具：O 发令前的序列来自同步锚点').toMatchObject({ kind: 'sequence-sync' });
      const edits = { place: { place: '地点一' }, sequence: { sequenceId: c.id } } as const;
      for (const name of order) await editO(s, edits[name]);
      // 真实入口更正已成历史的 H（O 已生效，H 不再是当前记录，不向后传播）：H 的序列与 O 的同步锚点不同。
      await s.editHire({ sequenceId: d.id });
      expect((await s.read(s.hire)).fields.sequenceId, '夹具：H 的序列与 O 的锚点不同').toBe(d.id);
      expect(d.id).not.toBe(syncRow!.value);
      expect((await s.read(s.o2.id)).fields, '夹具：命令已传播给 O2').toMatchObject({
        sequenceId: c.id,
        place: '地点一',
      });

      expect(await s.run('2026-10-10')).toMatchObject({ failed: [], errors: [] });
      // L 的序列是自己的同步锚点值，正是 O 发令前的值；L 的工作地是 O 发令前复制来的值。
      expect((await s.read(s.late.id)).fields.sequenceId).toBe(syncRow!.value);
      expect((await s.read(s.late.id)).fields.place).toBe('调动地点');
      // 序列：锚点不镜像，命令命中，O2 取 HR 在 O 上改成的序列，折叠后的有效来源仍是 O 的向后传播。
      expect((await s.read(s.o2.id)).fields.sequenceId).toBe(c.id);
      expect(await effectiveWriter(s, s.o2.id, 'preset:sequenceId')).toMatchObject({
        originKind: 'forward-update',
        value: c.id,
      });
      // 工作地：镜像成 O 新前驱 H 的值，与 O2 的新前驱 L 的值对不上，命令不命中，O2 随 L。
      expect((await s.read(s.o2.id)).fields.place).toBe('调动地点');
    },
  );
});

describe('AC-ORG-41 镜像逐条判：同一字段前后几条命令的发令前来源不同，不能沿用第一条的判定', () => {
  it('O 连改工作地：一（发令前复制 L，镜像）→ 改回 L 的值（发令前人工，不镜像）→ 二；只有第三条按原前值命中', async () => {
    const s = await sequenceScene(database().db, `f036-s4p-chain-${uniqueSuffix()}`, 'post', { hirePlace: '初始地点' });
    // O2 落地后的起点是 L 的“调动地点”。第 1 条镜像成 H 的“初始地点”不命中；第 2 条原前值“地点一”不命中；
    // 第 3 条发令前是人工值，保持原前值“调动地点”，恰与起点相同，命中后 O2 取“地点二”。
    // 若第 3 条也被当成要镜像的（沿用第 1 条的判定），前值变成“初始地点”，命令漏掉。
    for (const place of ['地点一', '调动地点', '地点二']) await editO(s, { place });
    expect((await s.read(s.o2.id)).fields.place, '夹具：命令已传播给 O2').toBe('地点二');

    expect(await s.run('2026-10-10')).toMatchObject({ failed: [], errors: [] });
    expect((await s.read(s.o2.id)).fields.place).toBe('地点二');
  });
});

describe('AC-ORG-41 镜像读取量：来源在重建集合里时，折叠量随来源行线性增长', () => {
  it('O 连发 N 条命令：折叠消费的来源行不超过来源自身该字段行数的两倍（不是每条命令重折叠前缀的 N²）', async () => {
    const s = await sequenceScene(database().db, `f036-s4p-volume-${uniqueSuffix()}`, 'post', {
      hirePlace: '初始地点',
    });
    const edits = 24;
    for (let index = 0; index < edits; index += 1) await editO(s, { place: `地点${index}` });

    const { w } = s;
    const db = database().db;
    const ownRows = await withTenant(db, w.tenant.id, async (tx) =>
      resultRows<{ n: number }>(
        await tx.execute(sql`SELECT count(*)::int AS n FROM employment_field_origins
          WHERE tenant_id=${w.tenant.id} AND business_id=${s.o.id} AND field_code='preset:place'`),
      ),
    );
    folded.rows = 0;
    const replay = await withTenant(db, w.tenant.id, async (tx) => {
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
    const fromO = replay!.get(s.o2.id)!.forward.filter(({ sourceId }) => sourceId === s.o.id);
    expect(fromO.length, '夹具：N 条命令都入选').toBe(edits);
    expect(folded.rows, `来源行共 ${ownRows[0]!.n} 条`).toBeLessThanOrEqual(2 * ownRows[0]!.n);
  });
});

describe('AC-ORG-41 镜像读取量：多个（来源，字段）键时，查询结果只单遍分组', () => {
  it('O 一次改 4 个字段、连改 8 次：来源行共 R 条，对查询结果的逐行读取不超过 2R（不是每个键重扫整份的 K×R）', async () => {
    const s = await sequenceScene(database().db, `f036-s4p-multikey-${uniqueSuffix()}`, 'post', {
      hirePlace: '初始地点',
    });
    const fields = ['place', 'dimension1', 'dimension2', 'dimension3'];
    const edits = 8;
    for (let index = 0; index < edits; index += 1)
      await editO(s, Object.fromEntries(fields.map((field) => [field, `${field}${index}`])));

    const { w } = s;
    reads.results.length = 0;
    const replay = await withTenant(database().db, w.tenant.id, async (tx) => {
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
      reads.results.length = 0;
      return loadReplayCommands(
        tx,
        context,
        s.person.id,
        s.late.id,
        points[0]!.cycle,
        points.map(({ id, date, order }) => ({ id, date, order })),
      );
    });
    const fromO = replay!.get(s.o2.id)!.forward.filter(({ sourceId }) => sourceId === s.o.id);
    expect(fromO.length, '夹具：8 条命令都入选').toBe(edits);
    const mirror = reads.results.filter(({ sample }) => !!sample && typeof sample === 'object' && 'refSeq' in sample);
    expect(mirror, '夹具：镜像加载读到来源行').toHaveLength(1);
    expect(mirror[0]!.length, '夹具：多个键共享同一份查询结果').toBeGreaterThanOrEqual(fields.length * edits);
    expect(mirror[0]!.gets).toBeLessThanOrEqual(2 * mirror[0]!.length);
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
