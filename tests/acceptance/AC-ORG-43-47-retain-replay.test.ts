/**
 * AC-ORG-43 / AC-ORG-47（F-036 S4′）：来源被删除后，目标上的 retain 行在迟到重建里继续生效（设计 §6.5.2 第 1 步）。
 * 夹具：H 入职；S 是 09-20 的直接调动（工作地“来源地点”）；I 是 10-07 的组织调整（在 L 的落地日之前，用来触发重建）；
 * T 是 10-11 的组织调整，复制 S；HR 把 S 的工作地改成“保留地点”并向后传播给 I、T；之后 S 被删除，I、T 上留下 retain 行；
 * 随后 F（10-12）由组织改名联动生成，复制 T 的值；最后 L（计划日 10-05）申请工作地“落地地点”，10-10 迟到落地，
 * 排在 T 之前，T 的前驱从 S 换成 L。
 */
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { edit, landingState, rename } from './AC-ORG-38-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';

const database = useTestDb();

async function retainScene(label: string, options: { deleteSource: boolean }) {
  const { db } = database();
  const w = await activationWorld(db, label);
  const { employee, hire } = await w.hired();
  const source = await w.session.business(
    employee.id,
    { kind: 'transfer', mode: 'direct', effectiveDate: '2026-09-20', fields: { place: '来源地点' } },
    (await w.session.getEmployee(employee.id)).revision,
  );
  const first = await rename(w, w.from, '2026-10-07');
  const org = await rename(w, first, '2026-10-11');
  // HR 改 S：S 是当前记录、T 是未来记录，所以“保留地点”向后传播给 T。
  await edit(w, source.id, { place: '保留地点' });
  if (options.deleteSource) {
    const deleted = await w.session.request('DELETE', `/businesses/${source.id}`, {
      ifMatch: (await w.business(source.id)).revision,
    });
    expect(deleted.status, await deleted.clone().text()).toBe(200);
  }
  await rename(w, org, '2026-10-12');
  const [inside, target, follower] = (await w.session.records(employee.id, '2026-10-12')).filter(
    ({ kind }) => kind === 'org_adjustment',
  );
  // L 在来源处理之后才申请：显式写入工作地“落地地点”，所以不是传播命令的目标。
  w.session.setNow('2026-10-02T01:00:00Z');
  const late = await w.approve(await w.apply(employee.id, '2026-10-05', { place: '落地地点' }), '2026-10-02T02:00:00Z');
  return { db, w, employee, hire, source, late, inside: inside!, target: target!, follower: follower! };
}

type Scene = Awaited<ReturnType<typeof retainScene>>;
type State = Awaited<ReturnType<typeof landingState>>;

const state = ({ db, w, employee }: Scene) => landingState(db, w.session.tenant.id, employee.id);
const payloadsOf = (s: State, id: string) => s.payloads.filter((row) => row.id === id);
const retainedOf = (s: State, id: string) => s.origins.filter((row) => row.id === id && row.kind === 'retain');
/** 字段当前生效的来源行：最近一条覆盖类行（复制 / 继承 / 判定行只是改接前驱，不改变取值）。 */
const effectiveOf = (s: State, id: string, field: string) =>
  s.origins
    .filter((row) => row.id === id && row.field === field && !['copy', 'inherit', 'resolved'].includes(row.kind))
    .at(-1);

async function land({ w, late }: Scene) {
  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ activated: [late.id], failed: [], errors: [] });
}

describe('F-036 S4′ retain 行与迟到重建', () => {
  it('AC-ORG-43 删除来源后保留当前值（含系统派生的雇佣关系类型），重建不改写、不追加载荷', async () => {
    const s = await retainScene(`f036-s4p-retain-${crypto.randomUUID()}`, { deleteSource: true });
    const { w, inside, target } = s;
    const before = await state(s);
    // I 紧接 S，雇佣关系类型由 S 派生；T 的工作地由 S 的传播命令写入：删除 S 时各自依赖它的字段都留下 retain 行。
    expect(
      retainedOf(before, inside.id).map(({ field, value }) => [field, value]),
      '夹具：I 的 retain 行',
    ).toEqual(
      expect.arrayContaining([
        ['preset:place', '保留地点'],
        ['preset:employType', 'internal'],
      ]),
    );
    expect(
      retainedOf(before, target.id).map(({ field, value }) => [field, value]),
      '夹具：T 的 retain 行',
    ).toEqual(expect.arrayContaining([['preset:place', '保留地点']]));
    await land(s);
    const after = await state(s);
    for (const { id } of [inside, target]) {
      expect((await w.session.record(id)).fields).toMatchObject({ place: '保留地点', employType: 'internal' });
      expect(payloadsOf(after, id), '值没变：不追加目标载荷').toEqual(payloadsOf(before, id));
      expect(retainedOf(after, id), 'retain 行原样保留，不重复追加').toEqual(retainedOf(before, id));
      // 系统派生（雇佣关系类型等）与其它被固定的字段：有效来源仍是那条 retain，值等于固定值，而不是按最终前驱重算的结果。
      for (const { field, value } of retainedOf(before, id)) {
        expect.soft(effectiveOf(after, id, field), `${id} ${field}`).toMatchObject({ kind: 'retain', value });
      }
    }
    // 判别力：S 被删后 I 的最终前驱换成入职记录（工作地“原地点”），保留值“保留地点”不是重算结果。
    expect((await w.session.record(s.hire.id)).fields.place).not.toBe('保留地点');
  });

  it('AC-ORG-43 对照：来源只被改期（未删除）时不产生 retain 行，旧位置的传播作废，目标回到最终前驱的值', async () => {
    const { db } = database();
    const w = await activationWorld(db, `f036-s4p-reschedule-${crypto.randomUUID()}`);
    const { employee, hire } = await w.hired();
    // 来源 L：计划日 10-05；O（10-07）由组织改名联动生成，复制 L。HR 在 10-06 更正 L 的工作地，向后传播给 O。
    const late = await w.session.business(
      employee.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { place: '调动地点' } },
      (await w.session.getEmployee(employee.id)).revision,
    );
    await rename(w, w.from, '2026-10-07');
    const o = (await w.session.records(employee.id, '2026-10-13')).find(({ kind }) => kind === 'org_adjustment')!;
    w.session.setNow('2026-10-06T01:00:00Z');
    await edit(w, late.id, { place: '更正地点' });
    expect((await w.session.record(o.id, '2026-10-13')).fields.place, '夹具：传播命中 O').toBe('更正地点');
    const before = await landingState(db, w.session.tenant.id, employee.id);
    expect(
      before.origins.filter(({ kind }) => kind === 'retain'),
      '夹具：没有删除来源',
    ).toEqual([]);

    // 10-10 调度把 L 挪到 O 之后：L 在旧位置发出的传播命令作废，不再改写 O，也不是“来源删除”所以不写 retain。
    expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ failed: [], errors: [] });
    const after = await landingState(db, w.session.tenant.id, employee.id);
    expect(after.timeline.map(({ id }) => id)).toEqual([hire.id, o.id, late.id]);
    expect(
      after.origins.filter(({ kind }) => kind === 'retain'),
      '改期不产生 retain',
    ).toEqual([]);
    expect((await w.session.record(o.id, '2026-10-13')).fields.place).toBe('原地点');
    expect(effectiveOf(after, o.id, 'preset:place')).not.toMatchObject({ kind: 'retain' });
    expect((await w.session.record(late.id, '2026-10-13')).fields.place, 'L 自己的更正保持').toBe('更正地点');
  });

  it('AC-ORG-47 来源删除后目标保留 retain 值，前驱值变了也不改；其后的复制记录读到保留值', async () => {
    const s = await retainScene(`f036-s4p-follow-${crypto.randomUUID()}`, { deleteSource: true });
    const { w, late, target, follower } = s;
    const before = await state(s);
    await land(s);
    const after = await state(s);
    // 前驱从“已删除的 S”换成 L（工作地“落地地点”）；T 仍取 retain 的“保留地点”，O 复制 T 的结果。
    expect((await w.session.record(late.id)).fields.place).toBe('落地地点');
    expect((await w.session.record(target.id)).fields.place).toBe('保留地点');
    expect((await w.session.record(follower.id)).fields.place).toBe('保留地点');
    expect(payloadsOf(after, follower.id), '跟随者值没变：不追加载荷').toEqual(payloadsOf(before, follower.id));
    expect(
      after.origins.filter(({ id, field }) => id === follower.id && field === 'preset:place').at(-1),
      '跟随者的来源仍是复制 T',
    ).toMatchObject({ kind: 'copy', source: target.id, value: '保留地点' });
    expect(after.timeline.map(({ id }) => id)).toEqual([
      s.hire.id,
      expect.any(String),
      late.id,
      target.id,
      follower.id,
    ]);
  });
  it('AC-ORG-43 保护：retain 比旧传播命令新时，命令不得盖掉保留值（命令的变动前值恰等于保留值）', async () => {
    const s = await retainScene(`f036-s4p-retain-race-${crypto.randomUUID()}`, { deleteSource: true });
    const { db, w, employee, hire, target } = s;
    const tenant = w.session.tenant.id;
    // 克隆一条真实命令，改成“来源 H（在重建集合之外，不做镜像）、保留地点 → 竞争地点”，创建序号排在 T 的 retain 行之前：旧命令与保留值竞争。
    await withTenant(db, tenant, async (tx) => {
      const [{ seq }] = resultRows<{ seq: string }>(
        await tx.execute(sql`SELECT min(seq)::text AS seq FROM employment_field_origins
          WHERE tenant_id=${tenant} AND business_id=${target.id}::uuid AND origin_kind='retain'`),
      ) as [{ seq: string }];
      const [point] = resultRows<{ date: string; order: number; version: number }>(
        await tx.execute(sql`SELECT t.start_date::text AS date, t.sort_order AS "order",
            (SELECT max(version_no) FROM employment_payload_versions
              WHERE tenant_id=${tenant} AND business_id=${hire.id}::uuid)::int AS version
          FROM employment_timeline t WHERE t.tenant_id=${tenant} AND t.record_id=${hire.id}::uuid`),
      );
      const changes = JSON.stringify([{ field: 'preset:place', before: '保留地点', after: '竞争地点' }]);
      await tx.execute(sql`INSERT INTO employment_propagation_commands (seq, tenant_id, employee_id, kind, trigger,
          source_business_id, source_version_no, source_record_id, source_point_date, source_point_order, until_date,
          until_order, changes, config, target_count, actor_user_id)
        SELECT ${(BigInt(seq) - 1n).toString()}::bigint, tenant_id, employee_id, kind, trigger, ${hire.id}::uuid,
          ${point!.version}, ${hire.id}::uuid, ${point!.date}::date, ${point!.order}, NULL, NULL,
          ${changes}::jsonb, config, 0, actor_user_id
        FROM employment_propagation_commands WHERE tenant_id=${tenant} AND employee_id=${employee.id}::uuid
          AND kind<>'status-propagate' ORDER BY seq LIMIT 1`);
    });
    const before = await state(s);
    await land(s);
    const after = await state(s);
    expect((await w.session.record(target.id)).fields.place, '保留值比旧命令新，不被命令盖掉').toBe('保留地点');
    expect(effectiveOf(after, target.id, 'preset:place')).toMatchObject({ kind: 'retain', value: '保留地点' });
    expect(payloadsOf(after, target.id), '值没变：不追加目标载荷').toEqual(payloadsOf(before, target.id));
  });
  it('AC-ORG-43 保护：比传播命令新的人工值不被重放覆盖（即使它恰好等于命令的变动前值）', async () => {
    const s = await retainScene(`f036-s4p-manual-${crypto.randomUUID()}`, { deleteSource: false });
    const { w, target, follower } = s;
    // 先删掉排在 T 之后的 F：这样改 T 不再向后传播，不产生以 T 为来源的新命令（那会让重建不自动进行）。
    const removed = await w.session.request('DELETE', `/businesses/${follower.id}`, {
      ifMatch: (await w.business(follower.id)).revision,
    });
    expect(removed.status, await removed.clone().text()).toBe(200);
    // HR 在传播之后把 T 的工作地手改回“来源地点”，正好等于命令的变动前值：只靠值匹配会被命令再次改成“保留地点”。
    await edit(w, target.id, { place: '来源地点' });
    const before = await state(s);
    await land(s);
    const after = await state(s);
    expect((await w.session.record(target.id)).fields.place).toBe('来源地点');
    expect(
      after.origins.filter(
        ({ id, field, kind }) => id === target.id && field === 'preset:place' && kind === 'forward-update',
      ),
      '不得再追加传播命令的覆盖行',
    ).toEqual(
      before.origins.filter(
        ({ id, field, kind }) => id === target.id && field === 'preset:place' && kind === 'forward-update',
      ),
    );
  });
});
