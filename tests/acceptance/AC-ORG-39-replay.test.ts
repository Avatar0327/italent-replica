/**
 * AC-ORG-39（F-036 S4′）：迟到重建重放历史传播命令时的目标级拒绝（设计 §6.5.2 第 2 步、§10.2 条件 e）。
 * 夹具：H 入职；L（计划日 10-05、10-10 迟到落地）显式写回“变动前”的值；10-07 的组织调整 I（窗口内）与
 * 10-11 的组织调整 O（窗口外）都复制前驱；HR 在 10-02 改 H（当前记录），向后传播给 I 与 O。
 * L 落地后 I、O 的起点复制 L 得到变动前的值，只有重放命令才能再改成命令的“变动后”。
 */
import { foldFieldOrigins, type FieldOriginKind } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { edit, landingState, rename } from './AC-ORG-38-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';
import { sql, withTenant } from '@italent/db';
import { resultRows } from './AC-ORG-people-support.js';
import { tenantApi } from './support/tenant-api.js';

const database = useTestDb();

interface SceneOptions {
  /** L 显式写入的字段（覆盖默认的“写回变动前的值”）。 */
  readonly lateFields?: Record<string, unknown>;
}

/** restore：库中经理已被命令链改成“二经理”，链的第二步（改给会成环的新经理）被拒。 */
async function replayScene(label: string, kind: 'cycle' | 'department' | 'restore', options: SceneOptions = {}) {
  const { db } = database();
  const w = await activationWorld(db, label);
  const { employee, hire } = await w.hired();
  const { employee: original } = await w.hired('合成原经理');
  const { employee: next } = await w.hired('合成新经理');
  const { employee: second } = await w.hired('合成二经理');
  await edit(w, hire.id, { directManagerId: original.id });
  const org = await rename(w, w.from, '2026-10-07');
  await rename(w, org, '2026-10-11');
  const [inside, outside] = (await w.session.records(employee.id, '2026-10-11')).filter(
    ({ kind: recordKind }) => recordKind === 'org_adjustment',
  );
  // 成环：新经理 10-08 起汇报给 H，H 的 10-07 起各记录若再以新经理为经理就成环。
  // 取 10-08 而不是 10-07：新经理自己 10-07 也有一条组织联动记录，同日两条的先后不确定，会让成环起点漂到 10-11；
  // 10-08 晚于 H 当前记录的区间（到 10-07 止），HR 编辑 H 当时不成环，而 I（10-07 起）、O（10-11 起）的区间里都会成环。
  // 成环调动在 10-08 当天就生效；若留到定时任务里，它和 L 在同一轮落地，先后不定，成环起点会漂到落地日。
  if (kind !== 'department') w.session.setNow('2026-10-08T01:00:00Z');
  const cycleRecord =
    kind !== 'department'
      ? await w.session.business(
          next.id,
          { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-08', fields: { directManagerId: employee.id } },
          (await w.session.getEmployee(next.id)).revision,
        )
      : undefined;
  // 引用不可用：调入部门 10-09 起停用，I（10-07）仍可用，O（10-11）不可用。
  if (kind === 'department') {
    const disabled = await tenantApi(db, { clock: () => new Date('2026-10-01T01:00:00Z') }).request(
      'PATCH',
      `/api/tenant/org/organizations/${w.to.id}`,
      {
        user: w.session.user.id,
        tenant: w.session.tenant.id,
        ifMatch: w.to.revision,
        body: { enabled: false, effectiveDate: '2026-10-09' },
      },
    );
    expect(disabled.status, await disabled.clone().text()).toBe(200);
  }
  // HR 改 H：H 是当前记录、I 与 O 是未来记录，所以向后传播并登记一条命令；被拒的字段当时就跳过。
  w.session.setNow('2026-10-02T01:00:00Z');
  if (kind === 'restore') await edit(w, hire.id, { directManagerId: second.id });
  await edit(
    w,
    hire.id,
    kind === 'department' ? { place: '乙地点', departmentId: w.to.id } : { place: '乙地点', directManagerId: next.id },
  );
  // L 在 HR 编辑之后才申请：显式写回变动前的值，所以不是这条传播命令的目标。
  const late = await w.approve(
    await w.apply(employee.id, '2026-10-05', {
      place: '原地点',
      directManagerId: original.id,
      departmentId: w.from.id,
      ...options.lateFields,
    }),
    '2026-10-03T02:00:00Z',
  );
  return { db, w, employee, hire, late, original, next, second, inside: inside!, outside: outside!, cycleRecord };
}

type Scene = Awaited<ReturnType<typeof replayScene>>;
type State = Awaited<ReturnType<typeof landingState>>;

const state = ({ db, w, employee }: Scene) => landingState(db, w.session.tenant.id, employee.id);
const payloadsOf = (s: State, id: string) => s.payloads.filter((row) => row.id === id);
const originsOf = (s: State, id: string, field: string) =>
  s.origins.filter((row) => row.id === id && row.field === field);
/**
 * 重建后目标追加的来源行（来源表只增不改，按 seq 排序，所以是 before 之后的尾部）。O 排在 L 之后，重建要把它的复制来源
 * 从原前驱改接到 L，所以会追加“复制 L”的来源行；重放被拒的字段不得再追加任何覆盖行（forward-update）。
 */
const appendedOrigins = (before: State, after: State, id: string) =>
  after.origins.filter((row) => row.id === id).slice(before.origins.filter((row) => row.id === id).length);

/** 命令台账只比 L 之外的来源：L 落地自己会登记迟到命令与落地命令。 */
const commandsExceptLate = (s: State, late: string) => s.commands.filter(({ source }) => source !== late);

async function skippedOf({ w }: Scene, id: string) {
  const audit = (await w.auditEvents(id)).find(({ action }) => action === 'employment.org-adjustment.rebased');
  return (audit?.after as { skipped?: unknown[] } | null | undefined)?.skipped ?? [];
}

async function land({ w, late }: Scene) {
  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ activated: [late.id], failed: [], errors: [] });
}

/** 目标某字段折叠后的有效来源（生产折叠函数）：删除判定、人工保留都按它认依据。 */
async function effectiveWriter({ db, w }: Scene, id: string, field: string) {
  const rows = await withTenant(db, w.session.tenant.id, async (tx) =>
    resultRows<{
      seq: string;
      kind: string;
      value: unknown;
      ref: string | null;
      reason: string | null;
      source: string | null;
    }>(
      await tx.execute(sql`SELECT seq::text AS seq, origin_kind AS kind, value, ref_seq::text AS ref, reason,
        COALESCE(source_business_id, source_record_id) AS source FROM employment_field_origins
        WHERE tenant_id=${w.session.tenant.id} AND business_id=${id}::uuid AND field_code=${field} ORDER BY seq`),
    ),
  );
  const folded = foldFieldOrigins(
    rows.map((row) => ({
      seq: BigInt(row.seq),
      fieldCode: field,
      originKind: row.kind as FieldOriginKind,
      value: row.value,
      refSeq: row.ref === null ? null : BigInt(row.ref),
      reason: row.reason,
      source: row.source,
    })),
  );
  return folded.get(field)?.lastWriter ?? null;
}

describe('F-036 S4′ 重放传播命令的目标级拒绝', () => {
  it('AC-ORG-39 经理在目标区间成环：重放跳过经理、工作地照常匹配，载荷版本、命令台账不变且不追加覆盖行', async () => {
    const s = await replayScene(`f036-s4p-cycle-${crypto.randomUUID()}`, 'cycle');
    const { w, late, original, inside, outside } = s;
    for (const { id } of [inside, outside]) {
      expect((await w.session.record(id)).fields, '夹具：传播当时只改了工作地').toMatchObject({
        place: '乙地点',
        directManagerId: original.id,
      });
    }
    const before = await state(s);
    await land(s);
    const after = await state(s);
    for (const { id } of [inside, outside]) {
      const fields = (await w.session.record(id)).fields;
      expect(fields).toMatchObject({ place: '乙地点', directManagerId: original.id });
      expect(payloadsOf(after, id), '目标载荷版本数不变').toEqual(payloadsOf(before, id));
      expect(
        originsOf(after, id, 'preset:directManagerId').map(({ value }) => value),
        '被拒的经理不得追加指向新经理的来源行',
      ).not.toContain(s.next.id);
      expect(await skippedOf(s, id)).toEqual([{ field: 'directManagerId', reason: 'REPORTING_CYCLE' }]);
      expect(
        originsOf(after, id, 'preset:directManagerId'),
        '经理的来源行一条不增（被拒字段撤回整条链，连复制行也不重排）',
      ).toEqual(originsOf(before, id, 'preset:directManagerId'));
    }
    expect(
      appendedOrigins(before, after, outside.id).filter(({ kind }) => kind !== 'copy'),
      'O 只追加改接到 L 的复制行，不追加覆盖行',
    ).toEqual([]);
    expect(commandsExceptLate(after, late.id)).toEqual(commandsExceptLate(before, late.id));
  });

  it('AC-ORG-39 对照：成环记录被删除后重放，经理被替换为新经理', async () => {
    const s = await replayScene(`f036-s4p-nocycle-${crypto.randomUUID()}`, 'cycle');
    const { w, hire, next, inside, outside, cycleRecord } = s;
    w.session.setNow('2026-10-03T01:00:00Z');
    const deleted = await w.session.request('DELETE', `/businesses/${cycleRecord!.id}`, {
      ifMatch: (await w.business(cycleRecord!.id)).revision,
    });
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    // 删除来源后，传播到新经理自己 10-11 组织调整上的“汇报给本人”按删除规则保留；对照要的是不成环，所以清掉这个保留值。
    const [retained] = (await w.session.records(next.id, '2026-10-11')).filter(
      ({ kind, effectiveDate }) => kind === 'org_adjustment' && effectiveDate === '2026-10-11',
    );
    await edit(w, retained!.id, { directManagerId: null });
    const before = await state(s);
    await land(s);
    const after = await state(s);
    for (const { id } of [inside, outside]) {
      expect((await w.session.record(id)).fields).toMatchObject({ place: '乙地点', directManagerId: next.id });
      expect(payloadsOf(after, id)).toHaveLength(payloadsOf(before, id).length + 1);
      // I 排在 L 之前，起点直接复制 H 的新经理；O 排在 L 之后，起点是 L 的原经理，只有重放命令才能换成新经理。
      expect(originsOf(after, id, 'preset:directManagerId').at(-1)).toMatchObject({
        kind: id === outside.id ? 'forward-update' : 'copy',
        source: hire.id,
        value: next.id,
      });
      expect(await skippedOf(s, id)).toEqual([]);
    }
  });

  it('AC-ORG-39 引用在目标生效日不可用：部门保持，工作地照常匹配，载荷版本、命令台账不变且不追加覆盖行', async () => {
    const s = await replayScene(`f036-s4p-unavailable-${crypto.randomUUID()}`, 'department');
    const { w, late, inside, outside } = s;
    expect((await w.session.record(inside.id)).fields, '夹具：10-07 部门可用，传播已写入').toMatchObject({
      place: '乙地点',
      departmentId: w.to.id,
    });
    expect((await w.session.record(outside.id)).fields, '夹具：10-11 部门已停用，传播跳过').toMatchObject({
      place: '乙地点',
      departmentId: w.from.id,
    });
    const before = await state(s);
    await land(s);
    const after = await state(s);
    expect((await w.session.record(outside.id)).fields).toMatchObject({ place: '乙地点', departmentId: w.from.id });
    expect(payloadsOf(after, outside.id), '目标载荷版本数不变').toEqual(payloadsOf(before, outside.id));
    expect(
      originsOf(after, outside.id, 'preset:departmentId').map(({ value }) => value),
      '不可用的部门不得追加指向停用部门的来源行',
    ).not.toContain(w.to.id);
    expect(
      appendedOrigins(before, after, outside.id).filter(({ kind }) => kind !== 'copy'),
      'O 只追加改接到 L 的复制行，不追加覆盖行',
    ).toEqual([]);
    expect(await skippedOf(s, outside.id)).toEqual([{ field: 'departmentId', reason: 'REFERENCE_UNAVAILABLE' }]);
    // I 的部门可用：传播结果是覆盖行，重放后保持，不报跳过。
    expect((await w.session.record(inside.id)).fields).toMatchObject({ place: '乙地点', departmentId: w.to.id });
    expect(await skippedOf(s, inside.id)).toEqual([]);
    expect(commandsExceptLate(after, late.id)).toEqual(commandsExceptLate(before, late.id));
  });
  it('AC-ORG-39 旧传播结果不是起点：L 显式改了工作地，O 复制 L 后命令的“变动前”不匹配，不能保留旧传播的乙地点', async () => {
    const s = await replayScene(`f036-s4p-oldstart-${crypto.randomUUID()}`, 'department', {
      lateFields: { place: '丙地点' },
    });
    const { w, inside, outside } = s;
    for (const { id } of [inside, outside]) {
      expect((await w.session.record(id)).fields.place, '夹具：旧命令（原地点→乙地点）已把它们改成乙地点').toBe(
        '乙地点',
      );
    }
    await land(s);
    // O 排在 L 之后：起点复制 L 的丙地点；命令要求“此刻为原地点”才改，丙地点不匹配，所以是丙地点而不是旧传播的乙地点。
    expect((await w.session.record(outside.id)).fields.place).toBe('丙地点');
    // I 排在 L 之前（窗口内、落地日之前），不受 L 影响，仍是传播结果。
    expect((await w.session.record(inside.id)).fields.place).toBe('乙地点');
  });

  it('AC-ORG-39 目标级拒绝恢复库值：链上第二步成环被拒，经理保持库中的二经理、不留中间来源行，同一命令的工作地照写', async () => {
    const s = await replayScene(`f036-s4p-restore-${crypto.randomUUID()}`, 'restore');
    const { w, second, original, next, inside, outside } = s;
    for (const { id } of [inside, outside]) {
      expect(
        (await w.session.record(id)).fields,
        '夹具：第一步已把经理改成二经理，第二步成环被拒、工作地已写',
      ).toMatchObject({
        directManagerId: second.id,
        place: '乙地点',
      });
    }
    const before = await state(s);
    await land(s);
    const after = await state(s);
    for (const { id } of [inside, outside]) {
      expect((await w.session.record(id)).fields).toMatchObject({ directManagerId: second.id, place: '乙地点' });
      // L 的经理是原经理：起点复制它，重放第一步改成二经理，第二步被拒后整条链恢复库里的二经理。
      expect(
        originsOf(after, id, 'preset:directManagerId').map(({ value }) => value),
        '不得追加指向新经理或原经理的中间来源行',
      ).not.toContain(next.id);
      expect(
        appendedOrigins(before, after, id).filter(({ field }) => field === 'preset:directManagerId'),
        '被拒字段整条链撤回，不追加任何来源行',
      ).toEqual([]);
      expect(originsOf(after, id, 'preset:directManagerId').at(-1)).not.toMatchObject({ value: original.id });
      expect(await skippedOf(s, id)).toEqual([{ field: 'directManagerId', reason: 'REPORTING_CYCLE' }]);
    }
  });

  it('AC-ORG-39 来源在重建集合 W 里：同一来源编辑两次，按来源重建后的前后值重放，O 的工作地来源落在最后一次编辑', async () => {
    const s = await replayScene(`f036-s4p-insource-${crypto.randomUUID()}`, 'department');
    const { db, w, late, inside, outside } = s;
    // HR 在 10-08 两次改 I（此时是当前记录），向后传播给 O；这两条命令的来源 I 排在 L 之后，在重建集合里。
    // 先同值确认 I 的工作地：否则发令前 I 的有效来源是 H 传播来的结果（DEC-1125 A 类，入口拒绝，见 AC-ORG-39-fail-closed）。
    w.session.setNow('2026-10-08T01:00:00Z');
    await edit(w, inside.id, { place: '乙地点' });
    await edit(w, inside.id, { place: '丙地点' });
    await edit(w, inside.id, { place: '丁地点' });
    expect((await w.session.record(outside.id)).fields.place, '夹具：传播已把 O 改成丁地点').toBe('丁地点');
    const commandsOfInside = () =>
      withTenant(db, w.session.tenant.id, async (tx) =>
        resultRows<{ version: number; changes: { field: string; before: unknown; after: unknown }[]; count: number }>(
          await tx.execute(sql`SELECT source_version_no AS version, changes, target_count AS count
            FROM employment_propagation_commands
            WHERE tenant_id=${w.session.tenant.id} AND source_record_id=${inside.id}::uuid
              AND trigger<>'late-execution' ORDER BY seq`),
        ),
      );
    const placeEdits = (await commandsOfInside()).filter(({ changes }) =>
      changes.some(({ field }) => field === 'preset:place'),
    );
    expect(
      placeEdits.map(({ changes }) => changes.find(({ field }) => field === 'preset:place')),
      '夹具：两条命令，丙→丁串成链',
    ).toEqual([
      { field: 'preset:place', before: '乙地点', after: '丙地点' },
      { field: 'preset:place', before: '丙地点', after: '丁地点' },
    ]);
    const before = await state(s);
    await land(s);
    const after = await state(s);
    // I 自己：人工编辑比传播新，保持最后一次手改。
    expect((await w.session.record(inside.id)).fields.place).toBe('丁地点');
    // O 起点复制 L（原地点）：H 的命令回到乙地点，I 的两条命令按 I 重建后的前后值接着改成丙、丁。
    expect((await w.session.record(outside.id)).fields.place).toBe('丁地点');
    const overrides = (x: State) => originsOf(x, outside.id, 'preset:place').filter(({ kind }) => kind !== 'copy');
    // 链收敛后的终值与库里仍有效的传播结果（I 的第二条命令）同源同版本同值，所以不重复登记覆盖行。
    expect(overrides(after), '覆盖行不增不减，最后一条仍是 I 最后一次编辑的传播结果').toEqual(overrides(before));
    // 目标 O 的有效传播结果来自 I 的最后一次编辑（来源与版本号以命令台账为准）。
    const [lastOverride] = await withTenant(db, w.session.tenant.id, async (tx) =>
      resultRows<{ source: string; version: number; value: unknown }>(
        await tx.execute(sql`SELECT COALESCE(source_business_id, source_record_id) AS source,
          source_version_no AS version, value FROM employment_field_origins
          WHERE tenant_id=${w.session.tenant.id} AND business_id=${outside.id}::uuid
            AND field_code='preset:place' AND origin_kind='forward-update' ORDER BY seq DESC LIMIT 1`),
      ),
    );
    expect(lastOverride).toEqual({ source: inside.id, version: placeEdits.at(-1)!.version, value: '丁地点' });
    expect(await commandsOfInside(), '落地不改历史命令').toEqual(placeEdits);
    // 夹具里调入部门 10-09 起停用：O 的部门仍按 H 的命令被拒，与 I 的工作地命令互不影响。
    expect(await skippedOf(s, outside.id)).toEqual([{ field: 'departmentId', reason: 'REFERENCE_UNAVAILABLE' }]);
    expect(commandsExceptLate(after, late.id)).toEqual(commandsExceptLate(before, late.id));
  });
  it('AC-ORG-39 来源在 W 里且重建起点与原前值不同：I 先同值确认再连续编辑，历史 H 之后被改，O 仍命中 I 的整条命令链', async () => {
    const s = await replayScene(`f036-s4p-mirror-${crypto.randomUUID()}`, 'department');
    const { w, hire, inside, outside } = s;
    w.session.setNow('2026-10-08T01:00:00Z');
    // I 先同值确认工作地（人工底值，不发命令），再连续编辑两次：第一条命令的“变动前”是被确认的乙地点，不是 I 重建后的起点。
    await edit(w, inside.id, { place: '乙地点' });
    await edit(w, inside.id, { place: '丙地点' });
    await edit(w, inside.id, { place: '丁地点' });
    // H 此时是历史记录（I 已生效），改成戊地点不再向后传播，但 L 落地重建后 I 的起点复制 H 得戊地点：与原前值不同。
    await edit(w, hire.id, { place: '戊地点' });
    for (const id of [inside.id, outside.id])
      expect((await w.session.record(id)).fields.place, '夹具：I 的编辑已传播到 O').toBe('丁地点');
    await land(s);
    expect((await w.session.record(inside.id)).fields.place, 'I 的最后一次手改保持').toBe('丁地点');
    // O 起点复制 L（原地点）：H 的命令改成乙地点，I 的两条命令各按自己那一版的前后值接着改成丙、丁。
    expect((await w.session.record(outside.id)).fields.place).toBe('丁地点');
    expect(await effectiveWriter(s, outside.id, 'preset:place')).toMatchObject({
      originKind: 'forward-update',
      source: inside.id,
      value: '丁地点',
    });
  });

  it('AC-ORG-39 值相同但依据已变：L 也写乙地点，O 复制 L 后旧命令不再匹配，旧的向后传播不得仍是有效来源', async () => {
    const s = await replayScene(`f036-s4p-basis-${crypto.randomUUID()}`, 'department', {
      lateFields: { place: '乙地点' },
    });
    const { w, hire, outside } = s;
    expect(await effectiveWriter(s, outside.id, 'preset:place'), '夹具：落地前有效来源是 H 的向后传播').toMatchObject({
      originKind: 'forward-update',
      source: hire.id,
    });
    await land(s);
    expect((await w.session.record(outside.id)).fields.place).toBe('乙地点');
    // 值没变，但依据变成了复制 L：旧 forward-update 要撤回，否则删除判定会继续按 H 的依赖处理。
    expect(await effectiveWriter(s, outside.id, 'preset:place')).toMatchObject({ originKind: 'copy', value: '乙地点' });
  });
  it('AC-ORG-39 只改备注的空命令不占读取上限：同一来源堆出 2001 条空命令，迟到落地仍照常重放有效命令', async () => {
    const s = await replayScene(`f036-s4p-empty-${crypto.randomUUID()}`, 'department');
    const { db, w, inside, outside } = s;
    // 备注不在传播字段清单里：真实编辑会发一条 changes 为空的命令。夹具把这条真实命令的行复制出 2000 份（只换 seq 与 id）。
    w.session.setNow('2026-10-08T01:00:00Z');
    await edit(w, inside.id, { remarks: '合成备注' });
    const tenant = w.session.tenant.id;
    const cloned = await withTenant(db, tenant, async (tx) => {
      const [empty] = resultRows<{ id: string }>(
        await tx.execute(sql`SELECT id FROM employment_propagation_commands
          WHERE tenant_id=${tenant} AND source_business_id=${inside.id}::uuid AND changes='[]'::jsonb
          ORDER BY seq DESC LIMIT 1`),
      );
      expect(empty, '夹具：备注编辑登记了一条空命令').toBeDefined();
      await tx.execute(sql`INSERT INTO employment_propagation_commands (tenant_id, employee_id, kind, trigger,
          source_business_id, source_version_no, source_record_id, source_point_date, source_point_order, until_date,
          until_order, changes, config, target_count, actor_user_id)
        SELECT tenant_id, employee_id, kind, trigger, source_business_id, source_version_no, source_record_id,
          source_point_date, source_point_order, until_date, until_order, changes, config, target_count, actor_user_id
        FROM employment_propagation_commands c CROSS JOIN generate_series(1, 2000)
        WHERE c.tenant_id=${tenant} AND c.id=${empty!.id}::uuid`);
      return resultRows<{ count: number }>(
        await tx.execute(sql`SELECT count(*)::int AS count FROM employment_propagation_commands
          WHERE tenant_id=${tenant} AND source_business_id=${inside.id}::uuid AND changes='[]'::jsonb`),
      )[0]!.count;
    });
    expect(cloned, '夹具：空命令超过 2000 条').toBeGreaterThan(2000);
    await land(s);
    expect((await w.session.record(outside.id)).fields.place, 'O 仍按 H 的命令重放').toBe('乙地点');
  });
  it('AC-ORG-39 读取上限按目标记录数，不按历史命令条数：前置当前记录堆出 1100 条非空命令，窗口内只有两个目标，迟到落地照常', async () => {
    const s = await replayScene(`f036-s4p-cap-${crypto.randomUUID()}`, 'department');
    const { db, w, hire, outside } = s;
    // 设计 §6.9 / §9 U3：超限的是 W 或值匹配候选的“后续记录数”。H 被反复编辑会留下很多条非空命令，它们不是目标。
    // 夹具把 H 那条真实的非空命令行复制出 1100 份（只换 seq 与 id）：旧命令同值，重放时首条之后都不再命中。
    const tenant = w.session.tenant.id;
    const total = await withTenant(db, tenant, async (tx) => {
      const [real] = resultRows<{ id: string }>(
        await tx.execute(sql`SELECT id FROM employment_propagation_commands
          WHERE tenant_id=${tenant} AND source_business_id=${hire.id}::uuid AND changes<>'[]'::jsonb
          ORDER BY seq DESC LIMIT 1`),
      );
      expect(real, '夹具：HR 编辑 H 登记了一条非空命令').toBeDefined();
      await tx.execute(sql`INSERT INTO employment_propagation_commands (tenant_id, employee_id, kind, trigger,
          source_business_id, source_version_no, source_record_id, source_point_date, source_point_order, until_date,
          until_order, changes, config, target_count, actor_user_id)
        SELECT tenant_id, employee_id, kind, trigger, source_business_id, source_version_no, source_record_id,
          source_point_date, source_point_order, until_date, until_order, changes, config, target_count, actor_user_id
        FROM employment_propagation_commands c CROSS JOIN generate_series(1, 1100)
        WHERE c.tenant_id=${tenant} AND c.id=${real!.id}::uuid`);
      return resultRows<{ count: number }>(
        await tx.execute(sql`SELECT count(*)::int AS count FROM employment_propagation_commands
          WHERE tenant_id=${tenant} AND source_business_id=${hire.id}::uuid AND changes<>'[]'::jsonb`),
      )[0]!.count;
    });
    expect(total, '夹具：非空命令超过 1000 条').toBeGreaterThan(1000);
    await land(s);
    expect((await w.session.record(outside.id)).fields.place, 'O 仍按 H 的命令重放').toBe('乙地点');
  });
});
