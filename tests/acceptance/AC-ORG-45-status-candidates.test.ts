/**
 * AC-ORG-45（F-036 S4′）：状态传播命令的候选读取与办理入职后的迟到落地（设计 §6.5.2 第 2 步）。
 * - 候选读取直接对真实的转正改期台账断言：迟到调动的计划日之后不能有独立业务（条件 b），推后区间内的目标到不了完整重建，
 *   所以读取规则单独验证——回滚命令记的是旧位置与区间上界，按自己的起点与 until 入选，不要求来源仍在旧位置。
 * - 办理入职的状态传播（待入职 → 试用 / 正式）：入职来源排在计划日之前，之后的组织调整记录跟着变状态，迟到落地后各自保持。
 */
import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { completePendingEntry } from '../../apps/api/src/modules/employment/employee-status.js';
import { loadReplayCommands } from '../../apps/api/src/modules/employment/late-rebuild-commands.js';
import type { EmploymentContext } from '../../apps/api/src/modules/employment/types.js';
import { createEmploymentBusiness } from '../../apps/api/src/modules/employment/write-service.js';
import { landingState, rename } from './AC-ORG-38-support.js';
import { lateTransfer, runLate, statusOf } from './AC-ORG-45-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { hire, pbWorld, regularizeAt, rescheduleRegularization, type PbWorld } from './AC-PB-support.js';

const database = useTestDb();

const contextOf = (w: PbWorld, revision: number, at = '2026-10-01T01:00:00Z') =>
  ({
    tenantId: w.session.tenant.id,
    userId: w.session.user.id,
    timezone: w.session.tenant.timezone,
    now: new Date(at),
    commandId: randomUUID(),
    expectedRevision: revision,
  }) satisfies EmploymentContext;

/** 用真实时间轴位置读候选命令：targets 是员工时间轴上的这些记录。 */
async function readCandidates(w: PbWorld, employeeId: string, ids: readonly string[]) {
  return withTenant(database().db, w.session.tenant.id, async (tx) => {
    const points = resultRows<{ id: string; date: string; order: number; cycle: string }>(
      await tx.execute(sql`SELECT record_id AS id, start_date::text AS date, sort_order AS "order", staff_id AS cycle
        FROM employment_timeline WHERE tenant_id=${w.session.tenant.id} AND employee_id=${employeeId}
        AND record_id = ANY(${`{${ids.join(',')}}`}::uuid[]) ORDER BY start_date, sort_order`),
    );
    return loadReplayCommands(
      tx,
      contextOf(w, 0),
      employeeId,
      randomUUID(),
      points[0]!.cycle,
      points.map(({ id, date, order }) => ({ id, date, order })),
    );
  });
}

describe('F-036 S4′ 状态传播候选读取', () => {
  it('AC-ORG-45 转正推后的回滚命令：按真实台账的旧位置与区间上界入选，只给区间内的目标', async () => {
    const { db } = database();
    const w = await pbWorld(db, `f036-s4p-cand-${crypto.randomUUID()}`, { approval: true });
    const { employee } = await hire(w, { months: 3 });
    const first = await rename(w, w.org, '2026-10-03');
    await rename(w, first, '2026-10-05');
    const [inside, outside] = (await w.session.records(employee.id, '2026-10-05')).filter(
      ({ kind }) => kind === 'org_adjustment',
    );
    const regularization = await regularizeAt(w, employee.id, '2026-10-02');
    const moved = await rescheduleRegularization(w, regularization, '2026-10-04');
    expect(moved.status, await moved.clone().text()).toBe(200);
    const read = await readCandidates(w, employee.id, [inside!.id, outside!.id]);
    expect(read, '读取没有超限').toBeDefined();
    // 台账里有两条：原命令（旧位置 10-02 起，试用 → 正式）与推后的回滚（旧位置 10-02 起、10-04 前，正式 → 试用）。
    // 来源转正单现在在 10-04，两条记的都是旧位置，仍按各自的起点与 until 入选：10-03 的目标拿到两条，区间之外的 10-05 只拿到原命令。
    expect(read!.get(inside!.id)!.status).toEqual([
      expect.objectContaining({ sourceId: regularization, from: 2, to: 3 }),
      expect.objectContaining({ sourceId: regularization, from: 3, to: 2 }),
    ]);
    expect(read!.get(outside!.id)!.status, '区间之外只有原命令，没有回滚').toEqual([
      expect.objectContaining({ sourceId: regularization, from: 2, to: 3 }),
    ]);
  });
});

describe('F-036 S4′ 办理入职后的迟到落地', () => {
  it.each([
    { probation: true, status: 2 },
    { probation: false, status: 3 },
  ])('AC-ORG-45 办理入职（有试用期=$probation）把待入职目标改为 $status，迟到落地后各目标保持自己的状态', async (c) => {
    const { db } = database();
    const w = await pbWorld(db, `f036-s4p-entry-${crypto.randomUUID()}`, { approval: true });
    const employee = await w.session.employee('待入职合成员工');
    const business = await withTenant(db, w.session.tenant.id, (tx) =>
      createEmploymentBusiness(
        tx,
        contextOf(w, employee.revision),
        employee.id,
        {
          kind: 'hire',
          mode: 'direct',
          effectiveDate: '2026-10-02',
          fields: { employType: 'internal', departmentId: w.org.id },
        },
        { entry: { pendingEntry: true } },
      ),
    );
    const first = await rename(w, w.org, '2026-10-07');
    await rename(w, first, '2026-10-11');
    const [inside, outside] = (await w.session.records(employee.id, '2026-10-11')).filter(
      ({ kind }) => kind === 'org_adjustment',
    );
    expect(await statusOf(w, inside!.id), '夹具：办理前目标跟随待入职').toMatchObject({ employeeStatus: 1 });
    // 记录的 revision 运行期有、类型未声明（与 AC-EMP-17 同口径）。
    const { revision } = (await w.session.records(employee.id, '2026-10-11')).find(
      ({ id }) => id === business.record!.id,
    ) as unknown as { revision: number };
    await withTenant(db, w.session.tenant.id, (tx) =>
      completePendingEntry(tx, contextOf(w, revision), business.record!.id, { probation: c.probation }),
    );
    for (const target of [inside!, outside!])
      expect(await statusOf(w, target.id), '夹具：办理入职的传播已把目标改成新状态').toMatchObject({
        employeeStatus: c.status,
      });
    const read = await readCandidates(w, employee.id, [inside!.id, outside!.id]);
    for (const target of [inside!, outside!])
      expect(read!.get(target.id)!.status, '办理入职的状态命令按来源位置入选').toEqual([
        expect.objectContaining({ sourceId: business.record!.id, from: 1, to: c.status }),
      ]);
    const late = await lateTransfer(w, employee.id, '2026-10-05');
    const before = await landingState(db, w.session.tenant.id, employee.id);
    await runLate(w, late.id);
    for (const target of [inside!, outside!])
      expect(await statusOf(w, target.id), '重建后保持办理入职传播的状态').toMatchObject({ employeeStatus: c.status });
    const after = await landingState(db, w.session.tenant.id, employee.id);
    expect(after.timeline.map(({ id }) => id)).toEqual([business.record!.id, inside!.id, late.id, outside!.id]);
    expect(after.payloads.filter(({ id }) => id === inside!.id)).toEqual(
      before.payloads.filter(({ id }) => id === inside!.id),
    );
  });
});
