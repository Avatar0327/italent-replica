/**
 * BE-11e2-1c，AC-OA-42（R2-T08 §5.6）兼职行受调整范围约束（DEC-1435 口径②）：新增 / 转移行的目标部门、结束 / 转移行的
 * 原兼职所在部门都须在范围内，出范围 400 ORG_ADJUSTMENT_OUT_OF_RANGE（section / orgId / field）；上级在范围内的本单新增组织算在内。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { newOrg } from './AC-OA-items-support.js';
import { ptCrudWorld, type Receipt } from './AC-OA-pt-crud-support.js';

const testDb = useTestDb();
const outOfRange = (orgId: string) => ({
  code: 'VALIDATION_FAILED',
  details: { reason: 'ORG_ADJUSTMENT_OUT_OF_RANGE', section: 'partTime', orgId, field: 'partTimeItems.departmentId' },
});
const expectOut = (res: Receipt, orgId: string) => {
  expect(res.status, JSON.stringify(res)).toBe(400);
  expect(res.error).toMatchObject(outOfRange(orgId));
};

describe('AC-OA-42 兼职行的调整范围', () => {
  it('新增 / 转移行目标部门出范围 → 400，不留行', async () => {
    const w = await ptCrudWorld(testDb().db, 'oa42-pt-target');
    const id = await w.draft([w.a]);
    const recordId = await w.record(w.a);
    expectOut(await w.apply(id, 'add', { operation: 1, employeeId: w.employeeId, departmentId: w.b }), w.b);
    const move = { operation: 3, employeeId: w.employeeId, partTimeRecordId: recordId, departmentId: w.b };
    expectOut(await w.apply(id, 'add', move), w.b);
    expect(await w.rows(id)).toEqual([]);
  });

  it('结束 / 转移行原兼职所在部门出范围 → 400', async () => {
    const w = await ptCrudWorld(testDb().db, 'oa42-pt-source');
    const id = await w.draft([w.a]);
    const recordId = await w.record(w.b);
    expectOut(await w.apply(id, 'add', { operation: 2, employeeId: w.employeeId, partTimeRecordId: recordId }), w.b);
    const move = { operation: 3, employeeId: w.employeeId, partTimeRecordId: recordId, departmentId: w.a };
    expectOut(await w.apply(id, 'add', move), w.b);
    expect(await w.rows(id)).toEqual([]);
  });

  it('目标为范围内上级下的本单新增组织 → 通过（按行 ID 判）', async () => {
    const w = await ptCrudWorld(testDb().db, 'oa42-pt-new-org');
    const id = await w.draft([w.a]);
    const inside = (await w.item(id, newOrg(w.a))).items[0]!.id;
    const row = await w.added(id, { operation: 1, employeeId: w.employeeId, departmentItemId: inside });
    expect(row.departmentItemId).toBe(inside);
  });
});
