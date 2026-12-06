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
  // F-036 S3′（DEC-278②）：窗口内带人工覆盖（hr-record）的组织调整不再挡住迟到调动，改为落地时重建，
  // 人工值保持；原先 C / C′ 在此记 REBUILD_REQUIRED，现与 C′ 空区间同一结果。
  expect(run).toMatchObject({ failed: [], errors: [] });
  expect(business).toMatchObject({ effectiveDate: a, activation: { status: 'effective' } });
  expect(after.timeline.find(({ id }) => id === late.id)).toMatchObject({ date: a });
  // 空区间：只多迟到调动一条改期版本；原区间非空：迟到调动多一条改期版本与一条重建版本，组织调整随前驱换回入职记录多一条。
  expect(after.payloads).toHaveLength(before.payloads.length + (day === a ? 1 : 3));
  expect(audits.filter(({ action }) => action === 'employment.transfer.rescheduled')).toHaveLength(1);
  expect(audits.filter(({ action }) => action === 'employment.activation.failed')).toEqual([]);
  const placeOrigins = (state: typeof after) =>
    state.origins.filter(({ id, field }) => id === adjustment.id && field === 'preset:place');
  // 人工补录的工作地（hr-record）重建后保持，不追加来源行；空区间时组织调整在 a 当天、不在重建范围。
  expect(placeOrigins(after)).toEqual(placeOrigins(before));
  expect((await w.session.record(adjustment.id)).fields.place).toBe('人工补录地点');
  expect(after.payloads.filter(({ id }) => id === adjustment.id)).toHaveLength(
    before.payloads.filter(({ id }) => id === adjustment.id).length + (day === a ? 0 : 1),
  );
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
  // 原区间非空时，组织调整带人工覆盖（hr-record）：重建后保持人工值；原区间为空时它没有覆盖，跟随更正后的前驱。
  expect(settled.payloads.filter(({ id }) => id === adjustment.id)).toHaveLength(
    beforeScheduler.payloads.filter(({ id }) => id === adjustment.id).length + (window ? 0 : 1),
  );
  expect((await w.session.record(adjustment.id)).fields.place).toBe(window ? '人工补录地点' : '更正地点');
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

// 设计 §10.2 条件 e（S4′ 起不再挡）：窗口内的组织调整生成之后，HR 更正了当时的当前记录（入职），留下一条
// 来源在前、目标在窗口内的传播命令；迟到调动落地时由规划内核重放它，目标保持“更正地点”，迟到调动照常落地。
it('AC-TRF-74 条件 e（S4′）：窗口内有要重放的传播命令时，迟到落地自动重建，重放后目标仍是更正值', async () => {
  const { db } = database();
  const w = await activationWorld(db, 'f036-replay-command');
  const { employee, hire } = await w.hired();
  const late = await w.approve(await w.apply(employee.id, p, { place: '调动地点' }), at('2026-10-01'));
  await rename(w, w.from, '2026-10-07');
  const adjustment = (await w.session.records(employee.id, '2026-10-07')).find(
    ({ kind }) => kind === 'org_adjustment',
  )!;
  // 2026-10-06：入职记录仍是当前记录，更正它会向后传播到刚生成的组织调整，并登记一条传播命令。
  w.session.setNow(at('2026-10-06'));
  await edit(w, hire.id, { place: '更正地点' });
  const before = await landingState(db, w.session.tenant.id, employee.id);
  expect(before.commands.filter(({ trigger }) => trigger !== 'materialize')).toHaveLength(1);

  expect(await w.runScheduler(at(a))).toMatchObject({ activated: [late.id], failed: [], errors: [] });
  expect((await w.business(late.id)).activation).toMatchObject({ status: 'effective' });
  const landed = await landingState(db, w.session.tenant.id, employee.id);
  const placeRows = (st: typeof landed, id: string) =>
    st.origins.filter((row) => row.id === id && row.field === 'preset:place');
  // 窗口内的组织调整：值与库中一致、载荷不变；旧来源行不动。入职的更正值已经在起点上（命令前值“原地点”不再匹配），
  // 旧传播依据不成立：追加撤回行和当前值的复制行，有效来源回到入职的复制（P2-c）。
  const placeBefore = placeRows(before, adjustment.id);
  expect(placeRows(landed, adjustment.id).slice(0, placeBefore.length)).toEqual(placeBefore);
  expect(placeRows(landed, adjustment.id).slice(placeBefore.length)).toMatchObject([
    { kind: 'fallback' },
    { kind: 'copy', source: hire.id, value: '更正地点' },
  ]);
  expect(landed.payloads.filter((row) => row.id === adjustment.id)).toEqual(
    before.payloads.filter((row) => row.id === adjustment.id),
  );
  const edits = (st: typeof landed) =>
    st.commands.filter(({ trigger }) => !['materialize', 'late-execution'].includes(trigger));
  expect(edits(landed), '更正登记的传播命令保持原样，不重复登记').toEqual(edits(before));
  // 迟到调动自己的显式值不被更正值覆盖，来源行只增不改（落地追加一个版本）。
  expect(placeRows(landed, late.id)).toEqual(placeRows(before, late.id));
  expect(landed.payloads.filter((row) => row.id === late.id).length).toBeGreaterThan(
    before.payloads.filter((row) => row.id === late.id).length,
  );
  expect((await w.auditEvents(late.id)).filter(({ action }) => action === 'employment.activation.failed')).toEqual([]);
  expect((await w.session.record(adjustment.id)).fields.place).toBe('更正地点');
  expect((await w.session.record(late.id)).fields.place).toBe('调动地点');
});

// 路径 A 有一笔已到期未执行的前序：漏掉审批写入前的预判时，L 会留下改期版本、不记失败（I1 不进段 ④）。
// 路径 C、C′ 的 L 已物化：段 ④ 若在重定位后重读区间，区间恒为空，L 会照基线落地。
it.each(['A', 'C', 'C′'] as const)(
  'AC-TRF-74 路径 %s（S4′）原区间非空且有要重放的传播命令：不再挡落地',
  async (path) => {
    const { db } = database();
    const w = await activationWorld(db, `f036-replay-${path}`);
    const { employee, hire } = await w.hired();
    const revision = async () => (await w.session.getEmployee(employee.id)).revision;
    const direct = async (fields: Record<string, unknown>) =>
      w.session.business(employee.id, { kind: 'transfer', mode: 'direct', effectiveDate: p, fields }, await revision());
    const prior =
      path === 'A'
        ? await w.approve(await w.apply(employee.id, '2026-10-03', { departmentId: w.to.id }), at('2026-10-01'))
        : undefined;
    const late =
      path === 'A'
        ? await w.apply(employee.id, p, { place: '调动地点' })
        : await direct({ departmentId: w.to.id, ...(path === 'C' ? { isDepartmentHead: true } : {}) });
    // C、C′ 的 L 已物化、员工随它进了调入部门，组织调整由调入部门改名生成。
    await rename(w, path === 'A' ? w.from : w.to, '2026-10-08');
    const adjustment = (await w.session.records(employee.id, '2026-10-08')).find(
      ({ kind }) => kind === 'org_adjustment',
    )!;
    // 2026-10-02：入职仍是当前记录，更正它向后传播到原区间内的组织调整，留下一条来源在区间之前的传播命令。
    w.session.setNow(at('2026-10-02'));
    await edit(w, hire.id, { place: '更正地点' });
    const state = () => landingState(db, w.session.tenant.id, employee.id);
    const before = await state();
    expect(before.commands.filter(({ trigger }) => trigger !== 'materialize')).toHaveLength(1);
    expect((await w.session.record(adjustment.id)).fields.place).toBe('更正地点');

    if (path === 'A') {
      const prerequisite = (await w.business(prior!.id)).activation;
      const approved = await w.approve(late, at(a));
      expect(approved.activation?.failureReason ?? null, '传播命令不再导致需重建').toBeNull();
      expect((await w.business(prior!.id)).activation).toEqual(prerequisite);
    } else {
      // C′ 的 L 无联动、已物化（reminderOnly）：复查不计入 activated，但它必须没有失败，且被改到执行日。
      expect(await w.runScheduler(at(a))).toMatchObject({
        activated: path === 'C' ? [late.id] : [],
        failed: [],
        errors: [],
      });
      expect(await w.business(late.id)).toMatchObject({ status: 'effective', effectiveDate: a });
    }
    const landed = await state();
    const placeRows = (st: typeof landed, id: string) =>
      st.origins.filter((row) => row.id === id && row.field === 'preset:place');
    const payloadsOf = (st: typeof landed, id: string) => st.payloads.filter((row) => row.id === id);
    const edits = (st: typeof landed) =>
      st.commands.filter(({ trigger }) => !['materialize', 'late-execution'].includes(trigger));
    const audits = await w.auditEvents(late.id);
    expect(audits.filter(({ action }) => action === 'employment.activation.failed')).toEqual([]);
    expect((await w.session.record(adjustment.id)).fields.place, '重放后目标仍是更正值').toBe('更正地点');
    // 更正登记的传播命令不重复登记，L 自己的来源行不变。
    expect(edits(landed)).toEqual(edits(before));
    expect(placeRows(landed, late.id)).toEqual(placeRows(before, late.id));
    if (path === 'A') {
      // 前序未落地：L 只追加一个改期版本和审计，目标载荷、字段来源、传播命令一行不多。
      expect(landed.origins).toEqual(before.origins);
      expect(landed.commands).toEqual(before.commands);
      expect(payloadsOf(landed, adjustment.id)).toEqual(payloadsOf(before, adjustment.id));
      expect(payloadsOf(landed, late.id)).toHaveLength(payloadsOf(before, late.id).length + 1);
      expect(audits.filter(({ action }) => action === 'employment.transfer.rescheduled')).toHaveLength(1);
      return;
    }
    // C、C′：L 已物化，改期后组织调整的前驱换成入职，重放由 L 的落地追加一版：来源是入职的复制行，值为更正值。
    const placeBefore = placeRows(before, adjustment.id);
    expect(placeRows(landed, adjustment.id).slice(0, placeBefore.length), '旧来源行保留').toEqual(placeBefore);
    // 起点复制入职的更正值（新的复制行），旧传播依据不成立，随后撤回（P2-c）：有效来源是这条复制行。
    expect(placeRows(landed, adjustment.id).slice(placeBefore.length)).toMatchObject([
      { kind: 'copy', source: hire.id, value: '更正地点' },
      { kind: 'fallback' },
    ]);
    expect(payloadsOf(landed, adjustment.id)).toHaveLength(payloadsOf(before, adjustment.id).length + 1);
    expect(landed.commands.filter(({ trigger }) => trigger === 'late-execution')).toHaveLength(1);
  },
);
