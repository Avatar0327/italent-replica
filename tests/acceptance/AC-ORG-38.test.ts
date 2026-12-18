import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { endWorld } from './AC-INTERN-end-support.js';
import { approveTask, edit, landingState, rename } from './AC-ORG-38-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';

const database = useTestDb();

it('AC-ORG-38 首轮重建时 L 继承 O 的规划结果，窗口外的组织调整也随前驱更新', async () => {
  const { db } = database();
  const w = await activationWorld(db, 'f036-first-rebuild');
  const { employee, hire } = await w.hired();
  const late = await w.approve(await w.apply(employee.id, '2026-10-05', {}), '2026-10-01T02:00:00Z');
  expect(late).toMatchObject({ status: 'approved', fields: { employType: null } });
  const org = await rename(w, w.from, '2026-10-07');
  const next = await rename(w, org, '2026-10-11');
  await rename(w, next, '2026-10-13');
  const adjustments = (await w.session.records(employee.id, '2026-10-13')).filter(
    ({ kind }) => kind === 'org_adjustment',
  );
  expect(adjustments).toHaveLength(3);
  const [inside, outside, later] = adjustments;
  for (const { fields } of adjustments) expect(fields).toMatchObject({ place: '原地点', employType: 'internal' });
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
  expect((await w.session.record(late.id)).fields).toMatchObject({ place: '更正地点', employType: 'internal' });
  const after = await state();
  expect(after.timeline.map(({ id }) => id)).toEqual([hire.id, inside!.id, late.id, outside!.id, later!.id]);
  for (const [record, predecessor] of [
    [inside!, hire],
    [outside!, late],
    [later!, outside!],
  ] as const) {
    expect.soft((await w.session.record(record.id)).fields, record.effectiveDate).toMatchObject({
      place: '更正地点',
      employType: 'internal',
    });
    expect
      .soft(
        after.origins.filter(({ id, field }) => id === record.id && field === 'preset:employType').slice(-1),
        record.effectiveDate,
      )
      .toMatchObject([{ kind: 'copy', source: predecessor.id, value: 'internal' }]);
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
  // L 的雇佣关系由落地派生，只有复制该值的组织调整才登记 copy。
  expect(after.origins.filter(({ id, field }) => id === late.id && field === 'preset:employType')).toEqual([]);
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

it('AC-ORG-38 计划日次日调度且没有后续记录，只顺延 L 并登记一条零命中命令', async () => {
  const { db } = database();
  const w = await activationWorld(db, 'f036-empty-next-day');
  const { employee, hire } = await w.hired();
  const late = await w.approve(await w.apply(employee.id, '2026-10-05', {}), '2026-10-01T02:00:00Z');
  const run = await w.runScheduler('2026-10-06T01:00:00Z');
  expect(run).toMatchObject({ activated: [late.id], failed: [], errors: [] });
  const after = await landingState(db, w.session.tenant.id, employee.id);
  expect(after.timeline).toMatchObject([{ id: hire.id }, { id: late.id, date: '2026-10-06' }]);
  expect(after.commands.filter(({ trigger }) => trigger === 'late-execution')).toEqual([
    { source: late.id, trigger: 'late-execution', targets: 0 },
  ]);
  expect(
    (await w.auditEvents(late.id)).filter(({ action }) => action === 'employment.transfer.rescheduled'),
  ).toHaveLength(1);
  expect(await w.runScheduler('2026-10-06T02:00:00Z')).toMatchObject({ activated: [], failed: [], errors: [] });
  expect(await landingState(db, w.session.tenant.id, employee.id)).toEqual(after);
});

it('AC-ORG-38 实习周期的迟到调动不重算之后的正式任职周期', async () => {
  const { db } = database();
  const w = await endWorld(db, 'f036-rebuild-separate-cycle');
  const { employee } = await w.hire('跨周期合成实习生', 'intern');
  const late = await w.session.business(
    employee.id,
    {
      kind: 'transfer',
      mode: 'application',
      effectiveDate: '2026-10-05',
      fields: { place: '实习调动地点' },
    },
    await w.revision(employee.id),
  );
  const submitted = await w.session.request('POST', `/businesses/${late.id}/submit`, {
    ifMatch: late.revision,
    body: {},
  });
  expect(submitted.status, await submitted.clone().text()).toBe(200);
  await approveTask(db, w.session.tenant.id, late.id, '2026-10-01T01:00:00Z');
  await rename(w, w.org, '2026-10-07');
  const regularization = await w.regularizeOk(employee.id, '2026-10-15', w.other.id);
  expect(await w.statusOf(regularization)).toBe('effective');
  await rename(w, w.other, '2026-10-17');
  const state = () => landingState(db, w.session.tenant.id, employee.id);
  const before = await state();
  const future = new Set(before.timeline.filter(({ date }) => date >= '2026-10-15').map(({ id }) => id));
  expect(future.size).toBe(2);
  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({
    activated: [late.id],
    failed: [],
    errors: [],
  });
  const after = await state();
  for (const key of ['payloads', 'origins', 'timeline'] as const) {
    expect(after[key].filter(({ id }) => future.has(id))).toEqual(before[key].filter(({ id }) => future.has(id)));
  }
  expect(after.commands.filter(({ trigger }) => trigger === 'late-execution')).toEqual([
    { source: late.id, trigger: 'late-execution', targets: 0 },
  ]);
});
