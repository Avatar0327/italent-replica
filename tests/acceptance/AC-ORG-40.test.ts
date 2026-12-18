/**
 * AC-ORG-40（F-036 S3′）：人工值与 system-input 在迟到重建后保持；甲（HR 补录点名同值）与丙（HR 补录只改备注）同一夹具。
 * 第一个用例的写入都发生在后续记录生成之前（不产生向后传播命令），“来源变化”指 HR 更正了被复制前驱的历史值（同 AC-ORG-38）；
 * 第二个用例：迟到调动 L 改期到 O 之后，L 在旧位置发出的向后更新作废，O 取最终前驱的值（§6.5.2）。
 * 第三个用例：O 先由 HR 点名同值，L 的更正再按值覆盖 O；作废 L 的旧传播后，O 回到 HR 人工确认的值。
 * 第四个用例：L 后连续 O1、O2，O2 的前驱与其余字段都不变、只恢复人工值，仍须写目标快照（第 3 轮审查 P2-7）。
 * 第五个用例：O2 生效日即执行日，L 同日插在 O2 之前；作废判定按插入后的最终相对顺序，L 的传播仍有效（P2-8）。
 * 各用例都经来源接口核对：重建后的现值与有效来源一致。
 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { landingState, rename, edit } from './AC-ORG-38-support.js';
import { activationWorld, type ActivationWorld } from './AC-TRF-activation-support.js';

const at = (day: string) => `${day}T01:00:00Z`;

const database = useTestDb();

/** 来源接口（GET …/field-origins）返回的工作地：现值、有效来源种类与来源业务。 */
async function placeOrigin(w: ActivationWorld, id: string) {
  const response = await w.session.request('GET', `/businesses/${id}/field-origins`);
  expect(response.status, await response.clone().text()).toBe(200);
  const { fields } = (await response.json()) as {
    fields: { fieldCode: string; value: unknown; origin: { kind: string; sourceBusinessId: string | null } | null }[];
  };
  const row = fields.find(({ fieldCode }) => fieldCode === 'preset:place')!;
  return { value: row.value, kind: row.origin?.kind ?? null, source: row.origin?.sourceBusinessId ?? null };
}

it('AC-ORG-40 人工值保持：甲点名同值保持，丙只补备注则工作地跟随前驱，直接显式值与补录值保持', async () => {
  const { db } = database();
  const w = await activationWorld(db, 'f036-s3p-manual-kept');
  const { employee, hire } = await w.hired();
  const late = await w.approve(await w.apply(employee.id, '2026-10-05', {}), '2026-10-01T02:00:00Z');
  const recordAt = async (date: string) =>
    (await w.session.records(employee.id, '2026-10-13')).find(
      ({ kind, effectiveDate }) => kind === 'org_adjustment' && effectiveDate === date,
    )!;

  // 丙：复制记录，HR 补录只改备注。
  const org1 = await rename(w, w.from, '2026-10-06');
  const bing = await recordAt('2026-10-06');
  await edit(w, bing.id, { remarks: '丙备注' });
  // 甲：复制记录，HR 补录点名工作地且与继承值相同。
  const org2 = await rename(w, org1, '2026-10-07');
  const jia = await recordAt('2026-10-07');
  await edit(w, jia.id, { place: '原地点' });
  // 补录：HR 补录点名不同的工作地。
  const org3 = await rename(w, org2, '2026-10-08');
  const supplement = await recordAt('2026-10-08');
  await edit(w, supplement.id, { place: '补录地点' });
  // 直接方式建单首版就显式填写工作地。
  const explicit = await w.session.business(
    employee.id,
    { kind: 'org_adjustment', mode: 'direct', effectiveDate: '2026-10-09', fields: { place: '显式地点' } },
    (await w.session.getEmployee(employee.id)).revision,
  );
  expect(org3.id).toBe(w.from.id);

  // 历史更正：入职记录的工作地改为“更正地点”（此时 L 之前的入职记录已不是当前记录，不向后传播）。
  w.session.setNow('2026-10-09T01:00:00Z');
  await edit(w, hire.id, { place: '更正地点' });
  expect((await w.session.record(bing.id)).fields.place).toBe('原地点');

  const before = await landingState(db, w.session.tenant.id, employee.id);
  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({
    activated: [late.id],
    failed: [],
    errors: [],
  });
  const after = await landingState(db, w.session.tenant.id, employee.id);
  expect(after.timeline.map(({ id }) => id)).toEqual([hire.id, bing.id, jia.id, supplement.id, explicit.id, late.id]);
  const place = async (id: string) => (await w.session.record(id, '2026-10-13')).fields.place;
  // 丙只补备注：工作地仍是复制前驱，前驱值变了就跟随；备注是人工值，保持。
  expect(await place(bing.id)).toBe('更正地点');
  expect((await w.session.record(bing.id, '2026-10-13')).fields.remarks).toBe('丙备注');
  // 甲点名了同值：是人工意图，前驱变化不改写。
  expect(await place(jia.id)).toBe('原地点');
  expect(await place(supplement.id)).toBe('补录地点');
  expect(await place(explicit.id)).toBe('显式地点');
  expect(await place(late.id)).toBe('显式地点');

  // 人工值不追加载荷版本，也不追加来源行；丙的工作地依据前驱，追加载荷版本和 copy 来源行。
  for (const id of [jia.id, supplement.id, explicit.id]) {
    expect
      .soft(
        after.payloads.filter((row) => row.id === id),
        id,
      )
      .toEqual(before.payloads.filter((row) => row.id === id));
    expect
      .soft(
        after.origins.filter((row) => row.id === id && row.field === 'preset:place'),
        id,
      )
      .toEqual(before.origins.filter((row) => row.id === id && row.field === 'preset:place'));
  }
  expect(after.payloads.filter(({ id }) => id === bing.id)).toHaveLength(
    before.payloads.filter(({ id }) => id === bing.id).length + 1,
  );
  expect(after.origins.filter(({ id, field }) => id === bing.id && field === 'preset:place').slice(-1)).toMatchObject([
    { kind: 'copy', source: hire.id, value: '更正地点' },
  ]);
  expect(after.origins.filter(({ id, field }) => id === bing.id && field === 'preset:remarks')).toEqual(
    before.origins.filter(({ id, field }) => id === bing.id && field === 'preset:remarks'),
  );
  expect(after.commands.filter(({ trigger }) => trigger === 'late-execution')).toEqual([
    { source: late.id, trigger: 'late-execution', targets: 0 },
  ]);
  // 现值与有效来源一致。
  expect(await placeOrigin(w, bing.id)).toEqual({ value: '更正地点', kind: 'copy', source: hire.id });
  expect(await placeOrigin(w, jia.id)).toEqual({ value: '原地点', kind: 'hr-record', source: null });
  expect(await placeOrigin(w, supplement.id)).toEqual({ value: '补录地点', kind: 'hr-record', source: null });
  expect(await placeOrigin(w, explicit.id)).toEqual({ value: '显式地点', kind: 'hr-input', source: null });
});

it('AC-ORG-40 旧位置传播作废：L 在 O 之前被更正的工作地，迟到改期到 O 之后不再传给 O，O 回到最终前驱的值', async () => {
  const { db } = database();
  const w = await activationWorld(db, 'f036-s3p-stale-forward');
  const { employee, hire } = await w.hired();
  // L：计划日 10-05 的直接调动，显式填工作地；O：10-07 由组织改名联动生成，复制 L。
  const late = await w.session.business(
    employee.id,
    { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { place: '调动地点' } },
    (await w.session.getEmployee(employee.id)).revision,
  );
  await rename(w, w.from, '2026-10-07');
  const o = (await w.session.records(employee.id, '2026-10-13')).find(({ kind }) => kind === 'org_adjustment')!;
  expect((await w.session.record(o.id, '2026-10-13')).fields.place).toBe('调动地点');

  // 调度尚未执行，L 仍是 10-06 的当前任职：HR 更正 L 的工作地，向后更新命中 O。
  w.session.setNow(at('2026-10-06'));
  await edit(w, late.id, { place: '更正地点' });
  expect((await w.session.record(o.id, '2026-10-13')).fields.place).toBe('更正地点');
  const before = await landingState(db, w.session.tenant.id, employee.id);
  expect(before.origins.filter(({ id, field }) => id === o.id && field === 'preset:place').at(-1)).toMatchObject({
    kind: 'forward-update',
    value: '更正地点',
  });

  // 10-10 调度把 L 挪到 O 之后：L 在旧位置发出的传播作废（§6.5.2），O 的工作地回到最终前驱 H 的值。
  expect(await w.runScheduler(at('2026-10-10'))).toMatchObject({ failed: [], errors: [] });
  const after = await landingState(db, w.session.tenant.id, employee.id);
  expect(after.timeline.map(({ id }) => id)).toEqual([hire.id, o.id, late.id]);
  expect((await w.session.record(o.id, '2026-10-13')).fields.place).toBe('原地点');
  expect(after.origins.filter(({ id, field }) => id === o.id && field === 'preset:place').at(-1)).toMatchObject({
    kind: 'copy',
    source: hire.id,
    value: '原地点',
  });
  // L 自己的人工更正保持。
  expect((await w.session.record(late.id, '2026-10-13')).fields.place).toBe('更正地点');
  // 来源接口不再返回 L 的旧传播行：新追加的 copy 行取代它，现值与有效来源一致。
  expect(await placeOrigin(w, o.id)).toEqual({ value: '原地点', kind: 'copy', source: hire.id });
});

it('AC-ORG-40 旧传播作废后回到人工值：O 先点名同值，L 的更正按值覆盖 O，迟到改期后 O 恢复 HR 确认的值', async () => {
  const { db } = database();
  const w = await activationWorld(db, 'f036-s3p-stale-over-manual');
  const { employee, hire } = await w.hired();
  const late = await w.session.business(
    employee.id,
    { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { place: '调动地点' } },
    (await w.session.getEmployee(employee.id)).revision,
  );
  await rename(w, w.from, '2026-10-07');
  const o = (await w.session.records(employee.id, '2026-10-13')).find(({ kind }) => kind === 'org_adjustment')!;

  // HR 先对 O 的工作地点名同值（hr-record），再更正 L：L 的向后更新按值匹配覆盖 O。
  w.session.setNow(at('2026-10-06'));
  await edit(w, o.id, { place: '调动地点' });
  expect(await placeOrigin(w, o.id)).toEqual({ value: '调动地点', kind: 'hr-record', source: null });
  await edit(w, late.id, { place: '更正地点' });
  expect(await placeOrigin(w, o.id)).toEqual({ value: '更正地点', kind: 'forward-update', source: late.id });
  const before = await landingState(db, w.session.tenant.id, employee.id);

  // 10-10 调度把 L 挪到 O 之后：L 的旧传播作废，O 回到 HR 人工确认的值，不跟随最终前驱 H。
  expect(await w.runScheduler(at('2026-10-10'))).toMatchObject({ failed: [], errors: [] });
  const after = await landingState(db, w.session.tenant.id, employee.id);
  expect(after.timeline.map(({ id }) => id)).toEqual([hire.id, o.id, late.id]);
  expect((await w.session.record(o.id, '2026-10-13')).fields.place).toBe('调动地点');
  expect(await placeOrigin(w, o.id)).toEqual({ value: '调动地点', kind: 'hr-record', source: null });
  // 人工值是有效来源：不追加 O 的工作地来源行，只追加恢复后的载荷版本。
  expect(after.origins.filter(({ id, field }) => id === o.id && field === 'preset:place')).toEqual(
    before.origins.filter(({ id, field }) => id === o.id && field === 'preset:place'),
  );
  expect(after.payloads.filter(({ id }) => id === o.id)).toHaveLength(
    before.payloads.filter(({ id }) => id === o.id).length + 1,
  );
  expect((await w.session.record(late.id, '2026-10-13')).fields.place).toBe('更正地点');
});

/** L 后连续两条组织调整 O1、O2：HR 先点名确认 O2 的工作地，再更正 L，L 的向后更新覆盖 O1、O2。 */
async function keptScene(name: string, secondDate: string) {
  const { db } = database();
  const w = await activationWorld(db, name);
  const { employee, hire } = await w.hired();
  const late = await w.session.business(
    employee.id,
    { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { place: '调动地点' } },
    (await w.session.getEmployee(employee.id)).revision,
  );
  const org1 = await rename(w, w.from, '2026-10-07');
  await rename(w, org1, secondDate);
  const adjustment = async (date: string) =>
    (await w.session.records(employee.id, '2026-10-13')).find(
      ({ kind, effectiveDate }) => kind === 'org_adjustment' && effectiveDate === date,
    )!;
  const o1 = await adjustment('2026-10-07');
  const o2 = await adjustment(secondDate);

  w.session.setNow(at('2026-10-06'));
  await edit(w, o2.id, { place: '调动地点' });
  expect(await placeOrigin(w, o2.id)).toEqual({ value: '调动地点', kind: 'hr-record', source: null });
  await edit(w, late.id, { place: '更正地点' });
  expect(await placeOrigin(w, o1.id)).toEqual({ value: '更正地点', kind: 'forward-update', source: late.id });
  expect(await placeOrigin(w, o2.id)).toEqual({ value: '更正地点', kind: 'forward-update', source: late.id });
  const before = await landingState(db, w.session.tenant.id, employee.id);
  // L 是已物化的直接调动（仅提醒复查），不计入 activated；是否重建看时间轴与载荷。
  expect(await w.runScheduler(at('2026-10-10'))).toMatchObject({ failed: [], errors: [] });
  const after = await landingState(db, w.session.tenant.id, employee.id);
  const place = async (id: string) => (await w.session.record(id, '2026-10-13')).fields.place;
  const placeRows = (state: typeof before, id: string) =>
    state.origins.filter((row) => row.id === id && row.field === 'preset:place');
  const versions = (state: typeof before, id: string) => state.payloads.filter((row) => row.id === id).length;
  return { w, hire, late, o1, o2, before, after, place, placeRows, versions };
}

it('AC-ORG-40 仅恢复人工值也写目标快照：L 改期到 O1、O2 之后，O2 的前驱仍是 O1，O2 新增一版并恢复 HR 确认的值', async () => {
  const { w, hire, late, o1, o2, before, after, place, placeRows, versions } = await keptScene(
    'f036-s3p-kept-only',
    '2026-10-08',
  );
  expect(after.timeline.map(({ id }) => id)).toEqual([hire.id, o1.id, o2.id, late.id]);
  // O1 复制前驱：L 的旧传播作废后回到最终前驱 H 的值。
  expect(await place(o1.id)).toBe('原地点');
  expect(await placeOrigin(w, o1.id)).toEqual({ value: '原地点', kind: 'copy', source: hire.id });
  // O2 的前驱与其余字段都没变，只恢复人工值：仍须新增一版快照，现值与有效来源一致。
  expect(versions(after, o2.id)).toBe(versions(before, o2.id) + 1);
  expect(await place(o2.id)).toBe('调动地点');
  expect(await placeOrigin(w, o2.id)).toEqual({ value: '调动地点', kind: 'hr-record', source: null });
  expect(placeRows(after, o2.id)).toEqual(placeRows(before, o2.id));
  expect(await place(late.id)).toBe('更正地点');
});

it('AC-ORG-40 同日插入对照：O2 生效日即执行日，L 按计划日插在 O2 之前，L 的传播仍有效，O2 保持更正值', async () => {
  const { w, hire, late, o1, o2, after, place } = await keptScene('f036-s3p-same-day', '2026-10-10');
  // O2 让出顺序号，L 排在它之前：时间轴为 [H, O1, L, O2]。
  expect(after.timeline.map(({ id }) => id)).toEqual([hire.id, o1.id, late.id, o2.id]);
  expect(after.timeline.filter(({ date }) => date === '2026-10-10').map(({ id }) => id)).toEqual([late.id, o2.id]);
  expect(await placeOrigin(w, o1.id)).toEqual({ value: '原地点', kind: 'copy', source: hire.id });
  // L 最终仍在 O2 之前：L 发出的向后更新不作废，O2 的工作地与有效来源都仍是 L 的更正。
  expect(await place(o2.id)).toBe('更正地点');
  expect(await placeOrigin(w, o2.id)).toEqual({ value: '更正地点', kind: 'forward-update', source: late.id });
  expect(await place(late.id)).toBe('更正地点');
});
