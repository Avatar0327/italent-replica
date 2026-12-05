/**
 * AC-ORG-40（F-036 S3′）：人工值与 system-input 在迟到重建后保持；甲（HR 补录点名同值）与丙（HR 补录只改备注）同一夹具。
 * 写入都发生在后续记录生成之前（不产生向后传播命令），“来源变化”指 HR 更正了被复制前驱的历史值（同 AC-ORG-38）。
 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { landingState, rename, edit } from './AC-ORG-38-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';

const database = useTestDb();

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
});
