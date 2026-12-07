/**
 * AC-TRF-69 / AC-ORG-44（F-036 S5′，DEC-269、设计 §6.6）：迟到落地的向后更新替换了离职记录的部门时，只记
 * `employment.forward-update.capacity_warning` 警告——不拦截落地、不重算编制；警告写入同事务的 outbox。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { lateEvents } from './AC-TRF-67-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';
import { capacityScene } from './AC-TRF-69-support.js';

const database = useTestDb();
const WARNING = 'employment.forward-update.capacity_warning';

async function exitScene(label: string) {
  const w = await activationWorld(database().db, label);
  const { employee } = await w.hired();
  const late = await w.session.business(
    employee.id,
    { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { departmentId: w.to.id } },
    (await w.session.getEmployee(employee.id)).revision,
  );
  const leave = await w.session.business(
    employee.id,
    { kind: 'leave', mode: 'direct', lastWorkDate: '2026-10-12', fields: {} },
    (await w.session.getEmployee(employee.id)).revision,
  );
  // 离职记录的部门由 HR 改回调出部门（= L 的变动前值）。
  const edited = await w.session.request('PATCH', `/records/${leave.id}`, {
    ifMatch: (await w.business(leave.id)).revision,
    body: { fields: { departmentId: w.from.id } },
  });
  expect(edited.status, await edited.clone().text()).toBe(200);
  return { w, late, leave };
}

it('AC-TRF-69 离职记录的部门被替换：落地不被拦截，只记 capacity_warning；离职日期与状态不变', async () => {
  const { w, late, leave } = await exitScene('f036-s5p-69-exit');
  expect((await w.business(leave.id)).fields.departmentId).toBe(w.from.id);
  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ failed: [], errors: [] });

  expect((await w.business(late.id)).activation).toMatchObject({ status: 'effective' });
  expect(await w.business(leave.id)).toMatchObject({
    status: 'effective',
    effectiveDate: '2026-10-13',
    fields: { departmentId: w.to.id },
  });
  const warnings = await lateEvents(w.db, w.session.tenant.id, WARNING);
  expect(warnings.map(({ objectId }) => objectId)).toEqual([leave.id]);
  expect(warnings[0]!.payload.meta).toMatchObject({ recordKind: 'leave', sourceBusinessId: late.id });
});

it('AC-ORG-44 capacity_warning 只在部门确实被替换时出现：部门对不上变动前值的离职记录不被替换、不记警告', async () => {
  const w = await activationWorld(database().db, 'f036-s5p-44-none');
  const { employee } = await w.hired();
  const other = await w.session.org('第三部门', { establishedOn: '2026-01-01' });
  const late = await w.session.business(
    employee.id,
    { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { departmentId: w.to.id } },
    (await w.session.getEmployee(employee.id)).revision,
  );
  const leave = await w.session.business(
    employee.id,
    { kind: 'leave', mode: 'direct', lastWorkDate: '2026-10-12', fields: {} },
    (await w.session.getEmployee(employee.id)).revision,
  );
  // 离职记录的部门由 HR 改成第三个部门：既不是 L 的变动前值（调出部门），也不是 L 的值。
  const edited = await w.session.request('PATCH', `/records/${leave.id}`, {
    ifMatch: (await w.business(leave.id)).revision,
    body: { fields: { departmentId: other.id } },
  });
  expect(edited.status, await edited.clone().text()).toBe(200);
  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ failed: [], errors: [] });
  expect((await w.business(late.id)).activation).toMatchObject({ status: 'effective' });
  expect((await w.business(leave.id)).fields.departmentId).toBe(other.id);
  expect(await lateEvents(w.db, w.session.tenant.id, WARNING)).toEqual([]);
});

describe('AC-TRF-69 超编警告只读（P1-1）：真超编出警告；带编 B 的分配与编制版本不被改写', () => {
  it('真超编：区间内的独立业务被替换进不足编制的调入部门，落地不被拦截，记一条 capacity_warning', async () => {
    const s = await capacityScene(database().db, 'f036-s5p-69-over', false);
    expect(await s.land('scheduler')).toMatchObject({ failed: [], errors: [] });
    expect((await s.w.business(s.late.id)).activation).toMatchObject({ status: 'effective' });
    expect((await s.w.business(s.inRange.id)).fields).toMatchObject({
      departmentId: s.destination.id,
      positionId: s.destinationPosition,
    });
    const warnings = await lateEvents(s.w.db, s.w.session.tenant.id, WARNING);
    expect(warnings.map(({ objectId }) => objectId)).toEqual([s.inRange.id]);
    expect(warnings[0]!.payload.meta).toMatchObject({ recordKind: 'transfer', sourceBusinessId: s.late.id });
  });

  it('带编 B 被替换：警告只读，B 的带编分配、全部编制对象的修订与版本落地前后一致', async () => {
    const s = await capacityScene(database().db, 'f036-s5p-69-carried', true);
    const before = await s.trace();
    expect(before.allocations.length).toBeGreaterThan(0);
    expect(await s.land('scheduler')).toMatchObject({ failed: [], errors: [] });
    expect((await s.w.business(s.late.id)).activation).toMatchObject({ status: 'effective' });
    // B 的部门确实被替换成 L 的值（向后更新照常），但带编分配与编制不动。
    expect((await s.w.business(s.inRange.id)).fields).toMatchObject({ departmentId: s.destination.id });
    expect(await s.trace()).toEqual(before);
  });
});
