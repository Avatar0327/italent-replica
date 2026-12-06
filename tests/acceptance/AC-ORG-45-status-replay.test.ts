/**
 * AC-ORG-45（F-036 S4′）：转正日期改期留下的状态传播，在迟到重建里单独判断（设计 §6.5.2 第 2 步、§6.7）。
 * 迟到调动 L 的计划日 p 之后不能有独立业务（条件 b），所以转正单 R 的新日期必须早于 p：
 *  - 提前组：R 由 10-09 提前到 10-03，区间 [10-03, 10-09) 内的 O1（10-07）由试用改成正式，区间外的 O2（10-11）本来就是正式；
 *  - 推后组：R 由 10-02 推后到 10-04，区间 [10-02, 10-04) 内的 P1（10-03）由正式改回试用，区间外的 P2（10-05）仍是正式；
 *    区间只在 p 之前，窗口内的 W（10-07）不受它影响。
 * 每个目标保留自己的入职状态；迟到重建不得把之后的任职记录退回“待入职”。
 */
import { runEmploymentActivations } from '@italent/api';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { approveTask, landingState, rename } from './AC-ORG-38-support.js';
import { hire, pbWorld, regularizeAt, rescheduleRegularization, type PbWorld } from './AC-PB-support.js';
import { cmd } from './support/tenant-api.js';

const database = useTestDb();

/** L：计划日 plannedDate 的调动申请，经审批中心通过，由定时任务在 10-10 迟到落地。 */
async function lateTransfer(w: PbWorld, employeeId: string, plannedDate: string) {
  const draft = await w.session.business(
    employeeId,
    { kind: 'transfer', mode: 'application', effectiveDate: plannedDate, fields: { place: '落地地点' } },
    (await w.session.getEmployee(employeeId)).revision,
  );
  const submitted = await w.session.request('POST', `/businesses/${draft.id}/submit`, {
    ifMatch: draft.revision,
    body: {},
  });
  expect(submitted.status, await submitted.clone().text()).toBe(200);
  await approveTask(w.db, w.session.tenant.id, draft.id, '2026-10-01T02:00:00Z');
  return draft;
}

async function runLate(w: PbWorld, lateId: string) {
  const { runs } = await runEmploymentActivations(
    w.db,
    cmd(),
    { tenantId: w.session.tenant.id },
    { clock: () => new Date('2026-10-10T01:00:00Z') },
  );
  expect(runs[0]).toMatchObject({ activated: [lateId], failed: [], errors: [] });
}

async function statusOf(w: PbWorld, id: string) {
  const response = await w.session.request('GET', `/businesses/${id}`);
  expect(response.status, await response.clone().text()).toBe(200);
  const { employeeStatus, entryStatus } = (await response.json()) as {
    employeeStatus: number;
    entryStatus: number | null;
  };
  return { employeeStatus, entryStatus };
}

describe('F-036 S4′ 状态传播与迟到重建', () => {
  it('AC-ORG-45 转正提前：区间内目标由试用变正式、区间外本来就是正式，重建后各自保持且入职状态不变', async () => {
    const { db } = database();
    const w = await pbWorld(db, `f036-s4p-earlier-${crypto.randomUUID()}`, { approval: true });
    const { employee, business } = await hire(w, { months: 3 });
    const first = await rename(w, w.org, '2026-10-07');
    await rename(w, first, '2026-10-11');
    const [inside, outside] = (await w.session.records(employee.id, '2026-10-11')).filter(
      ({ kind }) => kind === 'org_adjustment',
    );
    const regularization = await regularizeAt(w, employee.id, '2026-10-09');
    expect(await statusOf(w, inside!.id), '夹具：转正前区间内是试用').toEqual({ employeeStatus: 2, entryStatus: null });
    expect(await statusOf(w, outside!.id)).toEqual({ employeeStatus: 3, entryStatus: null });
    const moved = await rescheduleRegularization(w, regularization, '2026-10-03');
    expect(moved.status, await moved.clone().text()).toBe(200);
    expect(await statusOf(w, inside!.id), '夹具：改期提前后区间内传播成正式').toEqual({
      employeeStatus: 3,
      entryStatus: null,
    });
    const late = await lateTransfer(w, employee.id, '2026-10-05');
    const before = await landingState(db, w.session.tenant.id, employee.id);

    await runLate(w, late.id);
    expect(await statusOf(w, inside!.id)).toEqual({ employeeStatus: 3, entryStatus: null });
    expect(await statusOf(w, outside!.id)).toEqual({ employeeStatus: 3, entryStatus: null });
    expect(await statusOf(w, late.id)).toEqual({ employeeStatus: 3, entryStatus: null });
    expect(await statusOf(w, business.id), '入职记录不受影响').toMatchObject({ employeeStatus: 2 });
    const after = await landingState(db, w.session.tenant.id, employee.id);
    expect(after.timeline.map(({ id }) => id)).toEqual([business.id, regularization, inside!.id, late.id, outside!.id]);
    // 区间内目标的状态来自转正单的传播命令，而不是复制前驱：重放结果与库中一致，有效来源仍是传播行（不被复制行替换）。
    expect(
      after.origins.filter(({ id, field }) => id === inside!.id && field === 'status:employeeStatus').at(-1),
      '区间内目标的状态来源',
    ).toMatchObject({ kind: 'status-propagate', value: 3 });
    // I 排在 L 之前、状态没变：不追加载荷版本；O 排在 L 之后，只因复制了 L 的工作地追加一版，状态仍是正式。
    expect(after.payloads.filter((row) => row.id === inside!.id)).toEqual(
      before.payloads.filter((row) => row.id === inside!.id),
    );
    expect(after.payloads.filter((row) => row.id === outside!.id)).toHaveLength(
      before.payloads.filter((row) => row.id === outside!.id).length + 1,
    );
    expect((await w.session.record(outside!.id)).fields.place).toBe('落地地点');
  });

  it('AC-ORG-45 转正推后：区间内目标由正式改回试用、区间外保持正式，窗口内的记录不被区间影响', async () => {
    const { db } = database();
    const w = await pbWorld(db, `f036-s4p-later-${crypto.randomUUID()}`, { approval: true });
    const { employee } = await hire(w, { months: 3 });
    let org = await rename(w, w.org, '2026-10-03');
    org = await rename(w, org, '2026-10-05');
    await rename(w, org, '2026-10-07');
    const [inside, outside, window] = (await w.session.records(employee.id, '2026-10-07')).filter(
      ({ kind }) => kind === 'org_adjustment',
    );
    const regularization = await regularizeAt(w, employee.id, '2026-10-02');
    expect(await statusOf(w, inside!.id), '夹具：转正在 10-02，各目标都是正式').toEqual({
      employeeStatus: 3,
      entryStatus: null,
    });
    const moved = await rescheduleRegularization(w, regularization, '2026-10-04');
    expect(moved.status, await moved.clone().text()).toBe(200);
    expect(await statusOf(w, inside!.id), '夹具：推后后区间内改回试用').toEqual({
      employeeStatus: 2,
      entryStatus: null,
    });
    expect(await statusOf(w, outside!.id)).toEqual({ employeeStatus: 3, entryStatus: null });
    const late = await lateTransfer(w, employee.id, '2026-10-06');

    await runLate(w, late.id);
    expect(await statusOf(w, inside!.id)).toEqual({ employeeStatus: 2, entryStatus: null });
    expect(await statusOf(w, outside!.id)).toEqual({ employeeStatus: 3, entryStatus: null });
    expect(await statusOf(w, late.id)).toEqual({ employeeStatus: 3, entryStatus: null });
    expect(await statusOf(w, window!.id), '窗口内的记录是正式，不被区间影响').toEqual({
      employeeStatus: 3,
      entryStatus: null,
    });
  });
});
