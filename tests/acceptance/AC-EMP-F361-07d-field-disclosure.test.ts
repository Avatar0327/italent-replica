/**
 * F-361① S2 第 3 轮 AC-EMP-F361-07d（DEC-1016、设计 §2.3）：拒绝投影披露前，每个**随信封返回的字段**
 * 都要按对应详情接口的现行字段权口径验到可见；证明不了就整条回落通用提示。
 * P2-1 联动错误里的组织标识（`orgId`）按组织详情的 `id` 字段权复核；
 * P2-2 循环汇报的实名路径按员工详情的范围 + `name` 字段权复核路径上每个人。
 * 每例都先用同一套受控权限调“详情接口”，证明详情本身确实不给该字段，再断言删除拒绝信封也不给。
 */
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { asApi, ORGANIZATION, uniqueKey } from './AC-EMP-F361-support.js';
import type { RecordWorld } from './AC-EMP-F361-support.js';
import {
  cycleWorld,
  errorOf,
  GENERIC_LINKED,
  linkedWorld,
  scopeOf,
  SECRET_MANAGER,
} from './AC-EMP-F361-disclosure-support.js';
import { controlledApi, everyField, type ControlledGrants } from './AC-LNK-support.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();
const ASOF = '2026-10-01';
const LINKED = 'EMPLOYMENT_LINKED_CHANGES_EXIST';
const EMPLOYEE = MODULE_OBJECTS.employee.code;
const without = (object: string, ...hidden: string[]): ControlledGrants => ({
  fields: { [object]: everyField(object).filter((field) => !hidden.includes(field)) },
});
const operator = (w: RecordWorld, grants: ControlledGrants) =>
  controlledApi(w.db, w.as.tenant, w.as.user, grants, '2026-10-01T01:00:00Z');

describe('P2-1 联动错误的组织标识：按组织详情的 id 字段权复核', () => {
  it('只关闭组织标识查看权（删除权、组织范围、名称与角色字段都在）：详情不返回 id，删除 409 也不得出现该 UUID', async () => {
    const { w, transfer } = await linkedWorld(database().db, 'f361-07d-org-id');
    const grants = without(ORGANIZATION, 'id');
    const detail = await operator(w, grants)('GET', `/api/tenant/org/organizations/${w.to.id}`);
    expect(detail.status).toBe(200);
    expect(await detail.json()).not.toHaveProperty('id');

    const response = await w.removeRecord(transfer.id, {}, asApi(operator(w, grants)));
    const error = await errorOf(response);
    expect(error.status).toBe(409);
    expect(error.details).toEqual({ reason: LINKED });
    expect(error.message).toBe(GENERIC_LINKED);
    for (const leaked of [w.to.id, '调入部门', 'orgId', 'roles']) expect(error.text).not.toContain(leaked);
  });

  it('正对照：组织标识、名称与角色字段都可看：照常披露同一条联动（含 orgId）', async () => {
    const { w, transfer } = await linkedWorld(database().db, 'f361-07d-org-id-open');
    const scopes = { [ORGANIZATION]: scopeOf(w.as.tenant, ASOF, w.to.id) };
    const error = await errorOf(await w.removeRecord(transfer.id, {}, asApi(operator(w, { scopes }))));
    expect(error).toMatchObject({
      status: 409,
      details: { reason: LINKED, linkages: [{ kind: 'organization', orgId: w.to.id }, { kind: 'directManager' }] },
    });
  });
});

describe('P2-2 循环汇报实名路径：按员工详情的范围 + name 字段权复核路径上每个人', () => {
  const cycle = (error: Awaited<ReturnType<typeof errorOf>>) => {
    expect(error.status).toBe(400);
    expect(error.details).toMatchObject({ reason: 'REPORTING_CYCLE' });
  };

  it('只关闭员工 name 查看权（任职范围与直线经理字段都在）：员工详情不返回姓名，删除 400 也不得含经理姓名', async () => {
    const { w, yi } = await cycleWorld(database().db, 'f361-07d-cycle-name');
    const grants = without(EMPLOYEE, 'name');
    const detail = await operator(w, grants)('GET', `/api/tenant/employment/employees/${yi.id}`);
    expect(detail.status).toBe(200);
    expect(await detail.json()).not.toHaveProperty('name');

    const error = await errorOf(await w.removeRecord(w.toB.id, {}, asApi(operator(w, grants))));
    cycle(error);
    expect(error.text).not.toContain(SECRET_MANAGER);
  });

  it('员工详情范围不含路径上的经理（任职读范围仍覆盖）：员工详情 404，删除 400 也不得含其姓名', async () => {
    const { w, yi } = await cycleWorld(database().db, 'f361-07d-cycle-scope');
    const grants: ControlledGrants = { scopes: { [EMPLOYEE]: scopeOf(w.as.tenant, ASOF, w.a.id, w.b.id) } };
    const detail = await operator(w, grants)('GET', `/api/tenant/employment/employees/${yi.id}`);
    expect(detail.status).toBe(404);

    const error = await errorOf(await w.removeRecord(w.toB.id, {}, asApi(operator(w, grants))));
    cycle(error);
    expect(error.text).not.toContain(SECRET_MANAGER);
  });

  it('正对照：员工详情范围与 name 字段权都覆盖路径上的人：给出含姓名的完整路径', async () => {
    const { w } = await cycleWorld(database().db, 'f361-07d-cycle-open');
    const error = await errorOf(await w.removeRecord(w.toB.id, { key: uniqueKey('open') }, asApi(operator(w, {}))));
    cycle(error);
    expect(error.text).toContain(SECRET_MANAGER);
  });
});
