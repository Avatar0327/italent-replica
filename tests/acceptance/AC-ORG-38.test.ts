import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { edit, landingState, rename } from './AC-ORG-38-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';

const database = useTestDb();

it('AC-ORG-38 首轮重建时 L 继承 O 的规划结果，窗口外的组织调整也随前驱更新', async () => {
  const { db } = database();
  const w = await activationWorld(db, 'f036-first-rebuild');
  const { employee, hire } = await w.hired();
  const late = await w.approve(await w.apply(employee.id, '2026-10-05', {}), '2026-10-01T02:00:00Z');
  expect(late.status).toBe('approved');
  const org = await rename(w, w.from, '2026-10-07');
  await rename(w, org, '2026-10-11');
  const adjustments = (await w.session.records(employee.id, '2026-10-11')).filter(
    ({ kind }) => kind === 'org_adjustment',
  );
  expect(adjustments).toHaveLength(2);
  const [inside, outside] = adjustments;
  expect(adjustments.map(({ fields }) => fields.place)).toEqual(['原地点', '原地点']);
  w.session.setNow('2026-10-09T01:00:00Z');
  await edit(w, hire.id, { place: '更正地点' });
  expect((await w.session.record(inside!.id)).fields.place).toBe('原地点');

  const state = () => landingState(db, w.session.tenant.id, employee.id);
  const before = await state();
  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({
    activated: [late.id],
    failed: [],
    errors: [],
  });
  expect((await w.session.record(late.id)).fields.place).toBe('更正地点');
  const after = await state();
  expect(after.timeline.map(({ id }) => id)).toEqual([hire.id, inside!.id, late.id, outside!.id]);
  for (const [record, predecessor] of [
    [inside!, hire],
    [outside!, late],
  ] as const) {
    expect((await w.session.record(record.id)).fields.place).toBe('更正地点');
    expect(after.payloads.filter(({ id }) => id === record.id)).toHaveLength(
      before.payloads.filter(({ id }) => id === record.id).length + 1,
    );
    expect(
      after.origins.filter(({ id, field }) => id === record.id && field === 'preset:place').slice(-1),
    ).toMatchObject([{ kind: 'copy', source: predecessor.id, value: '更正地点' }]);
    expect(
      (await w.auditEvents(record.id)).filter(({ action }) => action === 'employment.org-adjustment.rebased'),
    ).toHaveLength(1);
  }
  expect(after.origins.filter(({ id, field }) => id === late.id && field === 'preset:place').slice(-1)).toMatchObject([
    { kind: 'inherit', source: inside!.id, value: '更正地点' },
  ]);
  expect(after.commands.filter(({ trigger }) => trigger === 'late-execution')).toEqual([
    { source: late.id, trigger: 'late-execution', targets: 0 },
  ]);
});

it('AC-ORG-38 起点复制拒绝会在目标区间成环的经理，仍写入工作地', async () => {
  const { db } = database();
  const w = await activationWorld(db, 'f036-rebuild-cycle');
  const { employee } = await w.hired();
  const { employee: manager } = await w.hired('合成经理');
  const late = await w.approve(
    await w.apply(employee.id, '2026-10-05', { place: '调动地点', directManagerId: manager.id }),
    '2026-10-01T02:00:00Z',
  );
  const org = await rename(w, w.from, '2026-10-07');
  await rename(w, org, '2026-10-11');
  const target = (await w.session.records(employee.id, '2026-10-11')).find(
    ({ effectiveDate }) => effectiveDate === '2026-10-11',
  )!;
  await w.session.business(
    manager.id,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-10-11',
      fields: { directManagerId: employee.id },
    },
    (await w.session.getEmployee(manager.id)).revision,
  );
  expect(target.fields).toMatchObject({ directManagerId: null, place: '原地点' });
  const state = () => landingState(db, w.session.tenant.id, employee.id);
  const before = await state();
  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({
    activated: [late.id],
    failed: [],
    errors: [],
  });
  expect((await w.session.record(late.id)).fields.directManagerId).toBe(manager.id);
  expect((await w.session.record(target.id)).fields).toMatchObject({ directManagerId: null, place: '调动地点' });
  const after = await state();
  const managerOrigins = (rows: typeof after.origins) =>
    rows.filter(({ id, field }) => id === target.id && field === 'preset:directManagerId');
  expect(managerOrigins(after.origins)).toEqual(managerOrigins(before.origins));
  expect(after.payloads.filter(({ id }) => id === target.id)).toHaveLength(2);
  expect(
    (await w.auditEvents(target.id)).find(({ action }) => action === 'employment.org-adjustment.rebased')?.after,
  ).toMatchObject({ skipped: [{ field: 'directManagerId', reason: 'REPORTING_CYCLE' }] });
});
