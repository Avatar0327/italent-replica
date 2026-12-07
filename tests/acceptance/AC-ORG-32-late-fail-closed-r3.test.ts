/**
 * 第 3 轮（S2-P2-01 / S2-P2-02，拆分后第 2 轮审查）：
 * - 已顺延但尚未落地的申请（批准当天因前序未落地留在队列）同日再执行时，必须先按原计划日复核 [原计划日, 执行日) 的
 *   blockers，再决定要不要追加改期版本；期间补入的带人工覆盖的组织调整，F-036 S3′ 起由重建接住（DEC-278②），
 *   T1 仍被未落地的 T2 挡住（定时生效与 HR 重试）。
 * - REBUILD_REQUIRED 的 blockers 豁免只在前后两笔没有跨对象联动依赖时成立：两笔触及同一个下属（新增下属 / 职责转交）
 *   时维持 DEC-112 门禁，后笔挂起、不生效，下属的经理不被倒序执行覆盖；按期执行的对照组最终经理为接收人。
 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { edit, landingState, rename as renameChain } from './AC-ORG-38-support.js';
import { versions } from './AC-JOB-sequence-support.js';
import { activationWorld, type ActivationWorld } from './AC-TRF-activation-support.js';
import { tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const REBUILD_REQUIRED = 'REBUILD_REQUIRED';
const revisionOf = async (w: ActivationWorld, employeeId: string) => (await w.session.getEmployee(employeeId)).revision;
const managerOf = async (w: ActivationWorld, hireId: string) => (await w.business(hireId)).fields.directManagerId;

/** F-007：改名选是 → 该组织在职员工在生效日各追加一条组织调整。 */
async function rename(w: ActivationWorld, org: { id: string; name: string; revision: number }, effectiveDate: string) {
  const api = tenantApi(w.db, { clock: () => new Date('2026-10-01T01:00:00Z') });
  const response = await api.request('PATCH', `/api/tenant/org/organizations/${org.id}`, {
    user: w.session.user.id,
    tenant: w.session.tenant.id,
    ifMatch: org.revision,
    body: { name: `${org.name}改名`, effectiveDate, addEmployment: true },
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

async function snapshot(w: ActivationWorld, employeeId: string) {
  return {
    records: await w.session.records(employeeId, '2026-10-12'),
    versions: await versions(w.db, w.session.tenant.id, employeeId),
    employeeStatus: (await w.session.getEmployee(employeeId)).status,
  };
}

async function expectRebuildRequired(
  w: ActivationWorld,
  late: { id: string },
  blockerIds: readonly string[],
  window: { planned: string; execution: string },
  failures = 1,
) {
  expect((await w.business(late.id)).activation).toMatchObject({
    status: 'failed',
    failureReason: REBUILD_REQUIRED,
    failureCount: failures,
  });
  expect((await w.todos()).find((item) => item.id === late.id)?.activation).toMatchObject({
    status: 'failed',
    failureReason: REBUILD_REQUIRED,
  });
  const failed = (await w.auditEvents(late.id)).filter((event) => event.action === 'employment.activation.failed');
  expect(failed).toHaveLength(failures);
  const last = failed.at(-1)!;
  expect(last.after).toMatchObject({
    reason: REBUILD_REQUIRED,
    detail: { plannedEffectiveDate: window.planned, executionDate: window.execution },
  });
  const blockers = (last.after!.detail as { blockers: { id: string }[] }).blockers.map((item) => item.id);
  expect(blockers.sort()).toEqual([...blockerIds].sort());
}

it('S2-P2-01 已顺延未落地的申请同日再执行：按原计划日复核区间；T2 区间只剩带人工覆盖的组织调整 → 重建后落地，T1 仍被未落地的 T2 挡住，HR 重试仍需重建', async () => {
  const w = await activationWorld(database().db, 'org32r3deferred');
  const person = await w.hired();
  const t1 = await w.approve(await w.apply(person.employee.id, '2026-10-05', { place: 'T1' }), '2026-10-01T02:00:00Z');
  // T1 尚未落地：T2 在 10-10 批准时只顺延到批准日、仍为审批通过（DEC-195②）。
  const t2 = await w.approve(
    await w.apply(person.employee.id, '2026-10-07', { departmentId: w.to.id, place: 'T2' }),
    '2026-10-10T01:00:00Z',
  );
  expect(t2).toMatchObject({ status: 'approved', effectiveDate: '2026-10-10' });
  await rename(w, w.from, '2026-10-08');
  const adjustment = (await w.session.records(person.employee.id, '2026-10-08')).find(
    (r) => r.kind === 'org_adjustment',
  )!;
  // 点名同值记录覆盖行（hr-record），且不会发传播命令。
  w.session.setNow('2026-10-08T01:00:00Z');
  await edit(w, adjustment.id, { place: adjustment.fields.place });
  const before = await snapshot(w, person.employee.id);
  expect(before.records.map((r) => r.kind)).toEqual(['hire', 'org_adjustment']);
  // F-036 S3′（DEC-278②）：原先带人工覆盖的组织调整让两笔都记 REBUILD_REQUIRED；现在它可重建。
  // 同日调度：T1 的区间含 T2（未落地的申请）与组织调整，仍需重建；T2 是 T1 的 blocker、不挂起，
  // 按它自己的原计划区间 [10-07, 10-10) 复核，只剩可重建的组织调整 → 重建后落地，不得因最新载荷已是当天而跳过复核。
  expect(await w.runScheduler('2026-10-10T02:00:00Z')).toMatchObject({
    activated: [t2.id],
    failed: [t1.id],
    errors: [],
  });
  expect((await w.business(t2.id)).activation).toMatchObject({ status: 'effective' });
  await expectRebuildRequired(w, t1, [t2.id, adjustment.id], { planned: '2026-10-05', execution: '2026-10-10' });
  // HR 重试：T2 已落地（原计划日 10-07 仍在 T1 的区间内），属于第二笔迟到落地，S6′ 之前维持 fail-closed：
  // T1 再次记 REBUILD_REQUIRED，blockers 只剩组织调整，不覆盖已落地的 T2。
  const retriedT1 = await w.retry(t1, '2026-10-10T04:00:00Z');
  expect(retriedT1.status, await retriedT1.clone().text()).toBe(200);
  await expectRebuildRequired(w, t1, [adjustment.id], { planned: '2026-10-05', execution: '2026-10-10' }, 2);
});

// 设计 §10.2 条件 e（S4′ 起不再挡）：窗口内的组织调整生成后，HR 更正了当时仍是当前记录的入职，留下一条来源在前、
// 目标在窗口内的传播命令；同日再执行时由规划内核重放它，T1 落地，组织调整仍是更正值。
it('S2-P2-01 条件 e（S4′）：已顺延未落地的申请，区间内有要重放的传播命令 → 自动重建落地，窗口内保持更正值，窗口后复制 T1', async () => {
  const w = await activationWorld(database().db, 'org32r3replay');
  const person = await w.hired();
  const t1 = await w.approve(await w.apply(person.employee.id, '2026-10-05', { place: 'T1' }), '2026-10-01T02:00:00Z');
  const first = await renameChain(w, w.from, '2026-10-07');
  // O2（10-11）排在 T1 落地日之后：复制 T1 的值，只有被原窗口重建才会变，传播命令的更正值到不了它。
  await renameChain(w, first, '2026-10-11');
  const [adjustment, after] = (await w.session.records(person.employee.id, '2026-10-12')).filter(
    (r) => r.kind === 'org_adjustment',
  );
  if (!adjustment || !after) throw new Error('夹具：应有两条组织调整');
  w.session.setNow('2026-10-06T01:00:00Z');
  await edit(w, person.hire.id, { place: '更正地点', remarks: '更正备注' });
  const state = () => landingState(w.db, w.session.tenant.id, person.employee.id);
  const before = await state();
  expect(before.commands.filter(({ trigger }) => trigger !== 'materialize')).toHaveLength(1);
  const rowsOf = (s: Awaited<ReturnType<typeof state>>, id: string, field: string) =>
    s.origins.filter((row) => row.id === id && row.field === field);
  const lastOf = (s: Awaited<ReturnType<typeof state>>, id: string, field: string) => rowsOf(s, id, field).at(-1);
  expect(lastOf(before, adjustment.id, 'preset:place'), '夹具：传播命令写进窗口内').toMatchObject({
    kind: 'forward-update',
    value: '更正地点',
  });
  expect(lastOf(before, after.id, 'preset:place'), '夹具：窗口后原本也被命令改成更正值').toMatchObject({
    kind: 'forward-update',
    value: '更正地点',
  });

  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ activated: [t1.id], failed: [], errors: [] });
  expect((await w.business(t1.id)).activation).toMatchObject({ status: 'effective' });
  const landed = await state();
  // 窗口内：起点复制入职的更正值，命令前后值已一致；两个字段的来源行与载荷一行不变。
  expect((await w.session.record(adjustment.id)).fields).toMatchObject({ place: '更正地点', remarks: '更正备注' });
  // 旧传播的依据不成立（起点已是更正值，命令前值“原地点”不再匹配）：值相同也撤回，并补一条当前值的复制行，
  // 不让有效来源回落到记着旧值的复制行（P2-c）。
  const placeBefore = rowsOf(before, adjustment.id, 'preset:place');
  const placeLanded = rowsOf(landed, adjustment.id, 'preset:place');
  expect(placeLanded.slice(0, placeBefore.length), '工作地：旧来源行不动').toEqual(placeBefore);
  expect(placeLanded.slice(placeBefore.length), '工作地：撤回旧传播，补当前值的复制行').toMatchObject([
    { kind: 'fallback' },
    { kind: 'copy', source: person.hire.id, value: '更正地点' },
  ]);
  expect(rowsOf(landed, adjustment.id, 'preset:remarks').slice(0, -1), '备注：旧来源行保留').toEqual(
    rowsOf(before, adjustment.id, 'preset:remarks'),
  );
  expect(lastOf(landed, adjustment.id, 'preset:remarks'), '备注：重建后改接入职').toMatchObject({
    kind: 'copy',
    source: person.hire.id,
    value: '更正备注',
  });
  expect(
    landed.payloads.filter((row) => row.id === adjustment.id).slice(0, -1),
    '载荷：旧版本保留，重建只追加一版',
  ).toEqual(before.payloads.filter((row) => row.id === adjustment.id));
  expect(landed.payloads.filter((row) => row.id === adjustment.id)).toHaveLength(
    before.payloads.filter((row) => row.id === adjustment.id).length + 1,
  );
  // 窗口后：前驱换成 T1，工作地复制 T1（命令的变动前是“原地点”，起点已不匹配，更正值不再传给它）；备注沿 T1 继承到更正值。
  expect((await w.session.record(after.id)).fields).toMatchObject({ place: 'T1', remarks: '更正备注' });
  const afterPlace = rowsOf(landed, after.id, 'preset:place');
  expect(afterPlace.at(-1), '旧传播行被撤回').toMatchObject({ kind: 'fallback' });
  expect(afterPlace.filter(({ kind }) => kind === 'copy').at(-1)).toMatchObject({
    source: t1.id,
    value: 'T1',
  });
  expect((await w.session.record(t1.id)).fields.place).toBe('T1');
});

// 第 3 轮（第 2 轮审查 P2-6）：已顺延但未落地的 T2，最新载荷日已是执行当天；它的原计划区间 [10-07, 10-10) 里留有
// 要重放的传播命令。S4′ 起传播命令不再挡 T2；T1 的窗口里仍有独立业务 T2（条件 b），照旧记需重建。
// 若段 ① 误取最新载荷日，T2 的区间为空，组织调整不会被重建，更正值就丢了：所以断言落地后组织调整仍是更正值。
it('S2-P2-01 已顺延未落地的申请同日再执行，原计划区间内有要重放的传播命令 → T2 自动重建落地，T1 仍被 T2 挡住', async () => {
  const w = await activationWorld(database().db, 'org32r3deferredreplay');
  const person = await w.hired();
  const t1 = await w.approve(await w.apply(person.employee.id, '2026-10-05', { place: 'T1' }), '2026-10-01T02:00:00Z');
  const t2 = await w.approve(
    await w.apply(person.employee.id, '2026-10-07', { departmentId: w.to.id, place: 'T2' }),
    '2026-10-10T01:00:00Z',
  );
  expect(t2).toMatchObject({ status: 'approved', effectiveDate: '2026-10-10' });
  await rename(w, w.from, '2026-10-09');
  const adjustment = (await w.session.records(person.employee.id, '2026-10-09')).find(
    (r) => r.kind === 'org_adjustment',
  )!;
  // 10-08 入职仍是当前记录：更正它向后传播到 10-09 的组织调整，登记一条来源在 T2 原区间之前的传播命令。
  w.session.setNow('2026-10-08T01:00:00Z');
  await edit(w, person.hire.id, { place: '更正地点', remarks: '更正备注' });
  // 备注不在传播字段里：组织调整的备注只有被原区间 [10-07, 10-10) 重建才会改接入职的更正值（继承）。
  expect((await w.session.record(adjustment.id)).fields.remarks ?? '', '夹具：落地前组织调整的备注还是旧值').not.toBe(
    '更正备注',
  );
  const before = await landingState(w.db, w.session.tenant.id, person.employee.id);
  expect(before.commands.filter(({ trigger }) => trigger !== 'materialize')).toHaveLength(1);

  expect(await w.runScheduler('2026-10-10T02:00:00Z')).toMatchObject({
    activated: [t2.id],
    failed: [t1.id],
    errors: [],
  });
  await expectRebuildRequired(w, t1, [t2.id, adjustment.id], { planned: '2026-10-05', execution: '2026-10-10' });
  expect((await w.business(t2.id)).activation).toMatchObject({ status: 'effective' });
  expect((await w.session.record(adjustment.id)).fields).toMatchObject({ place: '更正地点', remarks: '更正备注' });
  const landed = await landingState(w.db, w.session.tenant.id, person.employee.id);
  expect(
    landed.origins.filter((row) => row.id === adjustment.id && row.field === 'preset:remarks').at(-1),
    '备注：T2 按原区间重建，改接入职的更正值',
  ).toMatchObject({ kind: 'copy', source: person.hire.id, value: '更正备注' });
  expect((await w.session.record(t2.id)).fields.place).toBe('T2');
  // 失败的 T1 不写任何东西：T1 的载荷与来源行仍只有申请时的那些，组织调整的工作地来源行与重放前逐行相同。
  const placeRows = (s: typeof landed, id: string) =>
    s.origins.filter((row) => row.id === id && row.field === 'preset:place');
  expect(placeRows(landed, adjustment.id).slice(0, placeRows(before, adjustment.id).length)).toEqual(
    placeRows(before, adjustment.id),
  );
  expect(placeRows(landed, adjustment.id).slice(placeRows(before, adjustment.id).length)).toMatchObject([
    { kind: 'fallback' },
    { kind: 'copy', source: person.hire.id, value: '更正地点' },
  ]);
  expect(landed.payloads.filter((row) => row.id === t1.id)).toEqual(before.payloads.filter((row) => row.id === t1.id));
  expect(placeRows(landed, t1.id)).toEqual(placeRows(before, t1.id));
});

/** 主管 M、接收人 R 入职；下属 S 入职并汇报给 M。 */
async function managerScene(label: string) {
  const w = await activationWorld(database().db, label);
  const finalOrg = await w.session.org('最终部门', { establishedOn: '2026-01-01' });
  const m = await w.hired('调动主管 M');
  const r = await w.hired('接收人 R');
  const employee = await w.session.employee('下属 S');
  const hire = await w.session.business(
    employee.id,
    {
      kind: 'hire',
      mode: 'direct',
      effectiveDate: '2026-09-01',
      fields: { departmentId: w.from.id, directManagerId: m.employee.id, place: '原地点' },
    },
    employee.revision,
  );
  const s = { employee, hire };
  // T1：M 调入“调入部门”，新增下属 S（生效时把 S 的经理写为 M）；T2：M 再调入最终部门，把 S 的职责转交给 R。
  const t1 = await w.session.business(
    m.employee.id,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-10-05',
      fields: { departmentId: w.to.id, addedSubordinateIds: [s.employee.id], place: 'T1' },
    },
    await revisionOf(w, m.employee.id),
  );
  const t2 = await w.session.business(
    m.employee.id,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-10-07',
      fields: { departmentId: finalOrg.id, place: 'T2' },
    },
    await revisionOf(w, m.employee.id),
  );
  const linkage = await w.session.request('PUT', `/transfers/${t2.id}/linkage`, {
    ifMatch: t2.revision,
    body: {
      dutyTransfer: { subordinates: [{ employeeId: s.employee.id, receiverId: r.employee.id, relation: 'direct' }] },
    },
  });
  expect(linkage.status, await linkage.clone().text()).toBe(200);
  return { w, finalOrg, m, r, s, t1, t2 };
}

it('对照组：按期执行时 T1 先把 S 的经理写为 M，T2 再把 S 转交给 R，最终经理为 R', async () => {
  const { w, r, s, t1, t2 } = await managerScene('org32r3ontime');
  expect(await w.runScheduler('2026-10-05T01:00:00Z')).toMatchObject({ failed: [], errors: [] });
  expect((await w.business(t1.id)).activation).toMatchObject({ status: 'effective' });
  expect(await w.runScheduler('2026-10-07T01:00:00Z')).toMatchObject({ failed: [], errors: [] });
  expect((await w.business(t2.id)).activation).toMatchObject({ status: 'effective' });
  expect(await managerOf(w, s.hire.id)).toBe(r.employee.id);
});

it('S2-P2-02 两笔触及同一下属：有跨对象联动依赖，后笔不豁免、维持前序门禁挂起；S 的经理不被倒序执行覆盖', async () => {
  const { w, m, s, t1, t2 } = await managerScene('org32r3dependent');
  const run = await w.runScheduler('2026-10-10T01:00:00Z');
  expect(run).toMatchObject({ activated: [], failed: [t1.id], suspended: [t2.id], errors: [] });
  await expectRebuildRequired(w, t1, [t2.id], { planned: '2026-10-05', execution: '2026-10-10' });
  expect((await w.business(t2.id)).activation).toMatchObject({
    status: 'suspended',
    failureReason: 'PREDECESSOR_FAILED',
    blockedByBusinessId: t1.id,
  });
  expect(await managerOf(w, s.hire.id)).toBe(m.employee.id);
  // 被挂起的后笔不能越过失败的前序单独重试；前序重试仍因后笔在区间内记需重建，交 HR 处理（F-036 前）。
  expect((await w.retry(t2, '2026-10-10T02:00:00Z')).status).toBe(409);
  const retried = await w.retry(t1, '2026-10-10T03:00:00Z');
  expect(retried.status, await retried.clone().text()).toBe(200);
  await expectRebuildRequired(w, t1, [t2.id], { planned: '2026-10-05', execution: '2026-10-10' }, 2);
  expect((await w.business(t2.id)).activation).toMatchObject({ status: 'suspended' });
  expect(await managerOf(w, s.hire.id)).toBe(m.employee.id);
  // 待办：失败的 t1 与因前序失败挂起的 t2 各一条（离职设计 §10.1：挂起项同样出现在 HR 待办）
  expect((await w.todos()).map((item) => item.id)).toEqual([t1.id, t2.id]);
});
