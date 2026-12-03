import { useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import { personnelHooks } from '../../apps/api/src/modules/employment/personnel-hooks.js';
import { approveTask, edit, landingState, rename } from './AC-ORG-38-support.js';
import { activationWorld, seedLegacyOrgDeactivation } from './AC-TRF-activation-support.js';

const database = useTestDb();
const p = '2026-10-05';
const a = '2026-10-10';
const at = (day: string) => `${day}T01:00:00Z`;

it.each([
  { linked: true, day: '2026-10-08', path: 'C' },
  { linked: false, day: '2026-10-08', path: 'C′' },
  { linked: false, day: a, path: 'C′ 空区间' },
])('AC-TRF-74 $path 保留段 ① 的原区间判定', async ({ linked, day }) => {
  const { db } = database();
  const w = await activationWorld(db, `f036-window-${linked}-${day}`);
  const { employee } = await w.hired();
  const late = await w.session.business(
    employee.id,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: p,
      fields: { departmentId: w.to.id, ...(linked ? { isDepartmentHead: true } : {}) },
    },
    (await w.session.getEmployee(employee.id)).revision,
  );
  await rename(w, w.to, day);
  const adjustment = (await w.session.records(employee.id, day)).find(({ kind }) => kind === 'org_adjustment')!;
  expect(adjustment).toBeDefined();
  w.session.setNow(at(day));
  await edit(w, adjustment.id, { place: '人工补录地点' });

  const state = () => landingState(db, w.session.tenant.id, employee.id);
  const before = await state();
  expect(before.origins).toContainEqual(
    expect.objectContaining({
      id: adjustment.id,
      kind: 'hr-record',
      field: 'preset:place',
      value: '人工补录地点',
    }),
  );
  const run = await w.runScheduler(at(a));
  const business = await w.business(late.id);
  const after = await state();

  const audits = await w.auditEvents(late.id);
  if (day === a) {
    expect(run).toMatchObject({ failed: [], errors: [] });
    expect(business).toMatchObject({ effectiveDate: a, activation: { status: 'effective' } });
    expect(after.timeline.find(({ id }) => id === late.id)).toMatchObject({ date: a });
    expect(after.payloads).toHaveLength(before.payloads.length + 1);
    expect(audits.filter(({ action }) => action === 'employment.transfer.rescheduled')).toHaveLength(1);
    expect(after.payloads.filter(({ id }) => id === adjustment.id)).toEqual(
      before.payloads.filter(({ id }) => id === adjustment.id),
    );
  } else {
    expect.soft(run).toMatchObject({ failed: [late.id], errors: [] });
    expect.soft(business).toMatchObject({ effectiveDate: p, activation: { failureReason: 'REBUILD_REQUIRED' } });
    expect.soft(after).toEqual(before);
    expect(audits.filter(({ action }) => action === 'employment.activation.failed')).toMatchObject([
      {
        after: {
          reason: 'REBUILD_REQUIRED',
          detail: {
            plannedEffectiveDate: p,
            executionDate: a,
            blockers: [expect.objectContaining({ id: adjustment.id })],
          },
        },
      },
    ]);
    expect(audits.filter(({ action }) => action === 'employment.transfer.rescheduled')).toEqual([]);
  }
});

it.each([
  { failed: true, window: true },
  { failed: false, window: true },
  { failed: false, window: false },
  { failed: true, window: false },
])('AC-TRF-74 路径 A 前序失败=$failed，原区间非空=$window', async ({ failed, window }) => {
  const { db } = database();
  const w = await activationWorld(db, `f036-approval-${failed}-${window}`);
  const { employee, hire } = await w.hired();
  const previousDate = '2026-10-03';
  const predecessor = await w.approve(
    await w.apply(employee.id, previousDate, { departmentId: w.to.id }),
    at('2026-10-01'),
  );
  if (failed) {
    await seedLegacyOrgDeactivation(w, previousDate);
    expect(await w.runScheduler(at(previousDate))).toMatchObject({ failed: [predecessor.id], errors: [] });
  }
  const late = await w.apply(employee.id, p, {});
  const day = window ? '2026-10-08' : a;
  await rename(w, w.from, day);
  const adjustment = (await w.session.records(employee.id, day)).find(({ kind }) => kind === 'org_adjustment')!;
  expect(adjustment).toBeDefined();
  w.session.setNow(at(day));
  if (window) await edit(w, adjustment.id, { place: '人工补录地点' });

  const state = () => landingState(db, w.session.tenant.id, employee.id);
  const before = await state();
  const prior = (await w.business(predecessor.id)).activation;
  const approved = await w.approve(late, at(a));
  const after = await state();
  const audits = await w.auditEvents(late.id);
  const reschedules = audits.filter(({ action }) => action === 'employment.transfer.rescheduled');
  expect(approved.status).toBe('approved');
  expect(after.commands).toEqual(before.commands);
  expect(after.origins).toEqual(before.origins);
  expect(after.timeline).toEqual(before.timeline);
  expect((await w.business(predecessor.id)).activation).toEqual(prior);
  if (window) {
    expect.soft(approved.activation).toMatchObject({ status: 'failed', failureReason: 'REBUILD_REQUIRED' });
    expect.soft(approved.effectiveDate).toBe(p);
    expect.soft(after.payloads).toEqual(before.payloads);
    expect.soft(reschedules).toEqual([]);
    expect(audits.filter(({ action }) => action === 'employment.activation.failed')).toMatchObject([
      {
        after: {
          reason: 'REBUILD_REQUIRED',
          detail: {
            plannedEffectiveDate: p,
            executionDate: a,
            blockers: [expect.objectContaining({ id: adjustment.id })],
          },
        },
      },
    ]);
    return;
  }
  expect.soft(approved.effectiveDate).toBe(a);
  expect.soft(after.payloads).toHaveLength(before.payloads.length + 1);
  expect.soft(reschedules).toHaveLength(1);
  if (!failed) {
    expect(audits.filter(({ action }) => action.startsWith('employment.activation.'))).toEqual([]);
    return;
  }
  expect.soft(approved.activation).toMatchObject({
    status: 'suspended',
    failureReason: 'PREDECESSOR_FAILED',
    blockedByBusinessId: predecessor.id,
  });

  const retry = await w.retry(late, at(a));
  expect(retry.status).toBe(409);
  expect(await retry.json()).toMatchObject({ error: { details: { reason: 'PREDECESSOR_FAILED' } } });
  expect(await state()).toEqual(after);
  const deleted = await w.session.request('DELETE', `/businesses/${predecessor.id}`, {
    ifMatch: (await w.business(predecessor.id)).revision,
  });
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  await edit(w, hire.id, { place: '更正地点' });
  const beforeScheduler = await state();
  const nextDay = '2026-10-12';
  expect(await w.runScheduler(at(nextDay))).toMatchObject({ activated: [late.id], failed: [], errors: [] });
  const settled = await state();
  expect(settled.commands.filter(({ trigger }) => trigger === 'late-execution')).toEqual([
    { source: late.id, trigger: 'late-execution', targets: 0 },
  ]);
  expect(settled.payloads.filter(({ id }) => id === adjustment.id)).toHaveLength(
    beforeScheduler.payloads.filter(({ id }) => id === adjustment.id).length + 1,
  );
  expect((await w.session.record(adjustment.id)).fields.place).toBe('更正地点');
});

it('AC-TRF-74 段 ④ 写到中途失败时，改期、载荷、时间轴及台账一起回滚', async () => {
  const { db } = database();
  const w = await activationWorld(db, 'f036-rollback');
  const { employee, hire } = await w.hired();
  const late = await w.approve(await w.apply(employee.id, p, {}), at('2026-10-01'));
  const org = await rename(w, w.from, '2026-10-07');
  await rename(w, org, '2026-10-11');
  w.session.setNow(at('2026-10-09'));
  await edit(w, hire.id, { place: '更正地点' });
  const target = (await w.session.records(employee.id, '2026-10-11')).find(
    ({ effectiveDate }) => effectiveDate === '2026-10-11',
  )!;
  const state = () => landingState(db, w.session.tenant.id, employee.id);
  const before = await state();
  const sync = personnelHooks.sync;
  const port = vi.spyOn(personnelHooks, 'sync').mockImplementation(async (...args) => {
    if (args[3] === target.id)
      throw new AppError('CONFLICT', '测试注入：重建目标写入失败', {
        activationFailure: { reason: 'RULE_REJECTED', detail: { code: 'TEST_REBUILD_FAILURE' } },
      });
    await sync(...args);
  });
  try {
    expect(await w.runScheduler(at(a))).toMatchObject({ activated: [], failed: [late.id], errors: [] });
    expect(await state()).toEqual(before);
    const audits = await w.auditEvents(late.id);
    expect(audits.filter(({ action }) => action === 'employment.activation.failed')).toMatchObject([
      { after: { reason: 'RULE_REJECTED', detail: { code: 'TEST_REBUILD_FAILURE' } } },
    ]);
    expect(audits.filter(({ action }) => action === 'employment.transfer.rescheduled')).toEqual([]);
    expect(
      (await w.auditEvents(target.id)).filter(({ action }) => action === 'employment.org-adjustment.rebased'),
    ).toEqual([]);
  } finally {
    port.mockRestore();
  }
});

it.each(['B', 'C'] as const)('AC-TRF-74 路径 %s 前序未解决时不写改期、任职与台账', async (path) => {
  const { db } = database();
  const w = await activationWorld(db, `f036-block-${path}`);
  const { employee } = await w.hired();
  const day = '2026-10-03';
  const late =
    path === 'C'
      ? await w.session.business(
          employee.id,
          {
            kind: 'transfer',
            mode: 'direct',
            effectiveDate: p,
            fields: { departmentId: w.from.id, isDepartmentHead: true },
          },
          (await w.session.getEmployee(employee.id)).revision,
        )
      : await w.approve(await w.apply(employee.id, p, {}), at('2026-10-01'));
  const prior = await w.approve(await w.apply(employee.id, day, { departmentId: w.to.id }), at('2026-10-01'));
  await seedLegacyOrgDeactivation(w, day);
  expect(await w.runScheduler(at(day))).toMatchObject({ failed: [prior.id], errors: [] });
  const state = () => landingState(db, w.session.tenant.id, employee.id);
  const before = await state();
  expect(await w.runScheduler(at(a))).toMatchObject({ suspended: [late.id], activated: [], failed: [], errors: [] });
  expect((await w.business(late.id)).activation).toMatchObject({
    status: 'suspended',
    failureReason: 'PREDECESSOR_FAILED',
    blockedByBusinessId: prior.id,
  });
  expect(await state()).toEqual(before);
  expect((await w.retry(late, at(a))).status).toBe(409);
  expect(await state()).toEqual(before);
});

it('AC-TRF-74 路径 A 新保存点回滚改期与落地，审批待办仍办结', async () => {
  const { db } = database();
  const w = await activationWorld(db, 'f036-approval-savepoint');
  const { employee } = await w.hired();
  const late = await w.apply(employee.id, p, {});
  const state = () => landingState(db, w.session.tenant.id, employee.id);
  const before = await state();
  const sync = personnelHooks.sync;
  const port = vi.spyOn(personnelHooks, 'sync').mockImplementation(async (...args) => {
    if (args[3] === late.id)
      throw new AppError('CONFLICT', '测试注入：审批落地失败', {
        activationFailure: { reason: 'RULE_REJECTED', detail: { code: 'TEST_APPROVAL_LANDING_FAILURE' } },
      });
    await sync(...args);
  });
  try {
    await approveTask(db, w.session.tenant.id, late.id, at(a));
    expect(await w.business(late.id)).toMatchObject({
      status: 'approved',
      effectiveDate: p,
      activation: { status: 'failed', failureReason: 'RULE_REJECTED' },
    });
    expect(await state()).toEqual(before);
    const audits = await w.auditEvents(late.id);
    expect(audits.filter(({ action }) => action === 'employment.transfer.rescheduled')).toEqual([]);
    expect(audits.filter(({ action }) => action === 'employment.activation.failed')).toMatchObject([
      { after: { reason: 'RULE_REJECTED', detail: { code: 'TEST_APPROVAL_LANDING_FAILURE' } } },
    ]);
  } finally {
    port.mockRestore();
  }
});
