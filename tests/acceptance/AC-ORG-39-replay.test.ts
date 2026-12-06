/**
 * AC-ORG-39（F-036 S4′）：迟到重建重放历史传播命令时的目标级拒绝（设计 §6.5.2 第 2 步、§10.2 条件 e）。
 * 夹具：H 入职；L（计划日 10-05、10-10 迟到落地）显式写回“变动前”的值；10-07 的组织调整 I（窗口内）与
 * 10-11 的组织调整 O（窗口外）都复制前驱；HR 在 10-02 改 H（当前记录），向后传播给 I 与 O。
 * L 落地后 I、O 的起点复制 L 得到变动前的值，只有重放命令才能再改成命令的“变动后”。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { edit, landingState, rename } from './AC-ORG-38-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';
import { tenantApi } from './support/tenant-api.js';

const database = useTestDb();

async function replayScene(label: string, kind: 'cycle' | 'department') {
  const { db } = database();
  const w = await activationWorld(db, label);
  const { employee, hire } = await w.hired();
  const { employee: original } = await w.hired('合成原经理');
  const { employee: next } = await w.hired('合成新经理');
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
  if (kind === 'cycle') w.session.setNow('2026-10-08T01:00:00Z');
  const cycleRecord =
    kind === 'cycle'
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
  await edit(
    w,
    hire.id,
    kind === 'cycle' ? { place: '乙地点', directManagerId: next.id } : { place: '乙地点', departmentId: w.to.id },
  );
  // L 在 HR 编辑之后才申请：显式写回变动前的值，所以不是这条传播命令的目标。
  const late = await w.approve(
    await w.apply(employee.id, '2026-10-05', {
      place: '原地点',
      directManagerId: original.id,
      departmentId: w.from.id,
    }),
    '2026-10-03T02:00:00Z',
  );
  return { db, w, employee, hire, late, original, next, inside: inside!, outside: outside!, cycleRecord };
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
  it('AC-ORG-39 保护：命令的来源本身在重建集合里时不自动重放，迟到记录不落地、不写任何数据', async () => {
    const s = await replayScene(`f036-s4p-insource-${crypto.randomUUID()}`, 'department');
    const { w, late, inside } = s;
    // HR 在 10-08 改 I（此时是当前记录），向后传播给 O；这条命令的来源 I 排在 L 之后，前后值要按重建后的整版还原，本片不做。
    w.session.setNow('2026-10-08T01:00:00Z');
    await edit(w, inside.id, { place: '丙地点' });
    const before = await state(s);
    expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ activated: [] });
    expect((await w.business(late.id)).activation).toMatchObject({
      status: 'failed',
      failureReason: 'REBUILD_REQUIRED',
    });
    expect(await state(s), '失败不写任何任职数据').toEqual(before);
  });
});
