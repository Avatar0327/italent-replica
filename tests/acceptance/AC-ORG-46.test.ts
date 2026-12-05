/** AC-ORG-46（F-036 S3′）：首版显式填写的工作地，重建时起点取首版覆盖行，不取前驱；后接的复制记录读到同一个值。 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { landingState, rename } from './AC-ORG-38-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';

const database = useTestDb();

it('AC-ORG-46 首版显式填写的工作地在迟到重建后保持，后接的复制记录读到同一个值', async () => {
  const { db } = database();
  const w = await activationWorld(db, 'f036-s3p-explicit-first-version');
  const { employee, hire } = await w.hired();
  // 迟到调动 L 自己不填工作地：重建后继承最终前驱 O 的结果。
  const late = await w.approve(await w.apply(employee.id, '2026-10-05', {}), '2026-10-01T02:00:00Z');
  // 组织调整 O（窗口内）直接方式建单，首版就显式填了工作地，之后从未修改；它的前驱入职记录是“原地点”。
  const adjustment = await w.session.business(
    employee.id,
    { kind: 'org_adjustment', mode: 'direct', effectiveDate: '2026-10-07', fields: { place: '显式地点' } },
    (await w.session.getEmployee(employee.id)).revision,
  );
  // 后接一条 F-007 复制记录：改名联动生成，复制前驱。
  await rename(w, w.from, '2026-10-11');
  const copied = (await w.session.records(employee.id, '2026-10-11')).find(
    ({ kind, effectiveDate }) => kind === 'org_adjustment' && effectiveDate === '2026-10-11',
  )!;
  expect(copied.fields.place).toBe('显式地点');

  const before = await landingState(db, w.session.tenant.id, employee.id);
  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({
    activated: [late.id],
    failed: [],
    errors: [],
  });
  const after = await landingState(db, w.session.tenant.id, employee.id);
  expect(after.timeline.map(({ id }) => id)).toEqual([hire.id, adjustment.id, late.id, copied.id]);
  // 起点取首版覆盖行：O 的工作地不被前驱（入职的“原地点”）改写，不追加载荷版本，也不追加来源行。
  expect((await w.session.record(adjustment.id, '2026-10-11')).fields.place).toBe('显式地点');
  expect(after.payloads.filter(({ id }) => id === adjustment.id)).toEqual(
    before.payloads.filter(({ id }) => id === adjustment.id),
  );
  expect(after.origins.filter(({ id, field }) => id === adjustment.id && field === 'preset:place')).toEqual(
    before.origins.filter(({ id, field }) => id === adjustment.id && field === 'preset:place'),
  );
  // L 继承 O 的规划结果；后接的复制记录读到的也是显式值，依据换成 L（值同依据变，只追加来源行）。
  expect((await w.session.record(late.id, '2026-10-11')).fields.place).toBe('显式地点');
  expect((await w.session.record(copied.id, '2026-10-11')).fields.place).toBe('显式地点');
  expect(after.payloads.filter(({ id }) => id === copied.id)).toEqual(
    before.payloads.filter(({ id }) => id === copied.id),
  );
  expect(after.origins.filter(({ id, field }) => id === copied.id && field === 'preset:place').slice(-1)).toMatchObject(
    [{ kind: 'copy', source: late.id, value: '显式地点' }],
  );
});
