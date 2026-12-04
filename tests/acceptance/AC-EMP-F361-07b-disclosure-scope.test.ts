/**
 * F-361① S2 第 2 轮 AC-EMP-F361-07b（DEC-1016、设计 §2.3）：拒绝投影按“当前”权限逐对象验权。
 * P2-1 联动错误逐对象按目标对象自身读口径复核（组织详情范围、任职行可见性）；
 * P2-2 拒绝投影时重新解析当前读范围与字段权（入口放行后部分撤权）；
 * P2-3 档案删除的在途申请明细裁剪 status（无 status 查看权不返回），通用删除契约不变。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import {
  asApi,
  EMPLOYMENT,
  employmentFieldsWithout,
  ORGANIZATION,
  recordWorld,
  uniqueKey,
} from './AC-EMP-F361-support.js';
import type { RecordWorld } from './AC-EMP-F361-support.js';
import {
  cycleWorld,
  errorOf,
  GENERIC_LINKED,
  linkedWorld,
  revocableApi,
  scopeOf,
  SECRET_MANAGER,
} from './AC-EMP-F361-disclosure-support.js';
import { controlledApi, everyField, type ControlledGrants } from './AC-LNK-support.js';
import { linkageWorld } from './AC-LNK-support.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();
const ASOF = '2026-10-01';
const LINKED = 'EMPLOYMENT_LINKED_CHANGES_EXIST';
const LEAKS = ['调入部门', 'orgId', 'roles', '"label"', 'personInCharge', '负责人', '店长'];

const operator = (w: RecordWorld, grants: ControlledGrants) =>
  controlledApi(w.db, w.as.tenant, w.as.user, grants, '2026-10-01T01:00:00Z');

/** 以受控权限调新路由；返回拒绝信封，并断言无任何成功副作用。 */
async function refusedWith(w: RecordWorld, id: string, grants: ControlledGrants) {
  const before = await w.effects();
  const response = await w.removeRecord(id, {}, asApi(operator(w, grants)));
  const error = await errorOf(response);
  expect(await w.effects()).toEqual(before);
  return error;
}

function expectGeneric(error: Awaited<ReturnType<typeof errorOf>>, leaked: string[]) {
  expect(error.status).toBe(409);
  expect(error.details).toEqual({ reason: LINKED });
  expect(error.message).toBe(GENERIC_LINKED);
  for (const word of leaked) expect(error.text, `不得出现 ${word}`).not.toContain(word);
}

describe('P2-1 联动错误逐对象验权：目标对象自身的读口径', () => {
  it('组织详情范围不含该组织（任职写范围仍覆盖）：整体走通用提示，不含组织名 / orgId / 角色字样', async () => {
    const { w, transfer } = await linkedWorld(database().db, 'f361-07b-org-out');
    const scopes = { [ORGANIZATION]: scopeOf(w.as.tenant, ASOF, w.b.id) };
    expectGeneric(await refusedWith(w, transfer.id, { scopes }), [...LEAKS, w.to.id]);
  });

  it('组织详情范围含该组织（范围解析器已展开的下级集合里）：原样披露组织与直线经理联动', async () => {
    const { w, transfer } = await linkedWorld(database().db, 'f361-07b-org-in');
    const scopes = { [ORGANIZATION]: scopeOf(w.as.tenant, ASOF, w.b.id, w.to.id) };
    expect(await refusedWith(w, transfer.id, { scopes })).toMatchObject({
      status: 409,
      message: '已联动修改【调入部门】负责人、店长及 2 名员工的直线经理，请先调整后再删除',
      details: {
        reason: LINKED,
        linkages: [
          { kind: 'organization', orgId: w.to.id, roles: ['personInCharge', 'shopOwner'] },
          { kind: 'directManager', count: 2 },
        ],
      },
    });
  });

  it('新增下属的任职行不在任职读范围内：直线经理联动证明不了可见，整体走通用提示', async () => {
    const { w, transfer } = await linkedWorld(database().db, 'f361-07b-emp-out');
    // 记录在“调入部门”、前驱在 B（删除授权成立），两名新增下属在调出部门，不在范围里
    const scopes = { [EMPLOYMENT]: scopeOf(w.as.tenant, ASOF, w.to.id, w.b.id) };
    expectGeneric(await refusedWith(w, transfer.id, { scopes }), [...LEAKS, w.to.id]);
  });

  it('新增下属的任职行都在任职读范围内：照常披露', async () => {
    const { w, transfer } = await linkedWorld(database().db, 'f361-07b-emp-in');
    const scopes = { [EMPLOYMENT]: scopeOf(w.as.tenant, ASOF, w.to.id, w.b.id, w.from.id) };
    expect(await refusedWith(w, transfer.id, { scopes })).toMatchObject({
      status: 409,
      details: { reason: LINKED, linkages: [{ kind: 'organization' }, { kind: 'directManager', count: 2 }] },
    });
  });
});

describe('P2-1 职责转交联动（dutySubordinate / dutyOrgRole）逐对象验权', () => {
  async function dutyWorld(label: string) {
    const w = await linkageWorld(database().db, label);
    const third = await w.session.org('第三部门', { establishedOn: '2026-01-01' });
    const manager = await w.hire('调动人');
    const receiver = await w.hire('接收人');
    const direct = await w.hire('直线下属', { directManagerId: manager.employee.id }, third.id);
    const dotted = await w.hire('虚线下属', { dottedManagerId: manager.employee.id }, third.id);
    await w.setHead(w.from, manager.employee.id);
    const business = await w.saved(
      await w.transfer(manager, {
        mode: 'direct',
        submit: undefined,
        effectiveDate: '2026-09-20',
        linkage: {
          dutyTransfer: {
            subordinates: [
              { employeeId: direct.employee.id, receiverId: receiver.employee.id, relation: 'direct' },
              { employeeId: dotted.employee.id, receiverId: receiver.employee.id, relation: 'dotted' },
            ],
            orgRoles: [{ orgId: w.from.id, role: 'person_in_charge', receiverId: receiver.employee.id }],
          },
        },
      }),
    );
    const refuse = async (grants: ControlledGrants) => {
      const current = (await w.business(business.id)).revision;
      const response = await controlledApi(
        w.db,
        w.as.tenant,
        w.as.user,
        grants,
        '2026-10-01T01:00:00Z',
      )('DELETE', `/api/tenant/employment/records/${business.id}`, { ifMatch: current, key: uniqueKey('duty') });
      return errorOf(response);
    };
    return { w, third, refuse };
  }

  it('范围都覆盖：披露转交下属与组织角色；下属不在任职读范围：整体通用；负责人组织不在组织详情范围：整体通用', async () => {
    const { w, third, refuse } = await dutyWorld('f361-07b-duty');
    const kinds = (error: Awaited<ReturnType<typeof errorOf>>) =>
      ((error.details?.linkages ?? []) as { kind: string }[]).map((item) => item.kind).sort();
    const open = await refuse({
      scopes: { [EMPLOYMENT]: scopeOf(w.as.tenant, ASOF, w.from.id, w.to.id, third.id) },
    });
    expect(open).toMatchObject({ status: 409, details: { reason: LINKED } });
    expect(kinds(open)).toEqual(['dutyOrgRole', 'dutySubordinate', 'dutySubordinate']);

    const noSubordinates = await refuse({ scopes: { [EMPLOYMENT]: scopeOf(w.as.tenant, ASOF, w.from.id, w.to.id) } });
    expectGeneric(noSubordinates, ['dutySubordinate', 'dutyOrgRole', 'count']);

    const noRoleOrg = await refuse({ scopes: { [ORGANIZATION]: scopeOf(w.as.tenant, ASOF, w.to.id, third.id) } });
    expectGeneric(noRoleOrg, ['dutySubordinate', 'dutyOrgRole', 'count']);
  });
});

describe('P2-2 拒绝投影重新解析当前读范围与字段权（入口放行后部分撤权）', () => {
  it('联动：源记录仍有权，只收回关联组织的范围——通用提示，不披露组织名与角色', async () => {
    const { w, transfer } = await linkedWorld(database().db, 'f361-07b-live-org');
    const { rights, api } = revocableApi(w);
    rights.objectScopes = { [ORGANIZATION]: scopeOf(w.as.tenant, ASOF, w.b.id) };
    const error = await errorOf(await w.removeRecord(transfer.id, {}, api));
    expectGeneric(error, [...LEAKS, w.to.id]);
  });

  it('联动：收回下属所在部门的任职范围（源记录与前驱仍在范围）——通用提示', async () => {
    const { w, transfer } = await linkedWorld(database().db, 'f361-07b-live-emp');
    const { rights, api } = revocableApi(w);
    rights.scope = scopeOf(w.as.tenant, ASOF, w.to.id, w.b.id);
    expectGeneric(await errorOf(await w.removeRecord(transfer.id, {}, api)), [...LEAKS, w.to.id]);
  });

  it('联动：入口字段权齐全、之后收回直线经理字段查看权——通用提示', async () => {
    const { w, transfer } = await linkedWorld(database().db, 'f361-07b-live-field');
    const { rights, api } = revocableApi(w);
    const all = new Set(everyField(EMPLOYMENT).filter((field) => field !== 'directManagerId'));
    rights.txFields = all;
    expectGeneric(await errorOf(await w.removeRecord(transfer.id, {}, api)), [...LEAKS, w.to.id]);
  });

  it('在途申请：源记录仍有权，只收回申请所在 / 员工当前所在部门的范围——不列申请明细，计入 hiddenCount', async () => {
    const w = await recordWorld(database().db, 'f361-07b-live-pending');
    // 员工 9/20 起在 C；申请（10/20，调入调入部门）挂在其后
    await w.addBusiness({
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-09-20',
      fields: { departmentId: w.c.id },
    });
    await w.apply(w.subject.employee.id, '2026-10-20', { departmentId: w.to.id });
    const { rights, api } = revocableApi(w);
    rights.scope = scopeOf(w.as.tenant, ASOF, w.a.id, w.b.id);
    const before = await w.effects();
    const error = await errorOf(await w.removeRecord(w.toB.id, {}, api));
    expect(error, error.text).toMatchObject({
      status: 409,
      details: { reason: 'EMPLOYMENT_PENDING_APPLICATION_EXISTS', applications: [], hiddenCount: 1 },
    });
    expect(await w.effects()).toEqual(before);

    // 对照：当前范围仍覆盖申请所在部门时照常列出
    rights.scope = scopeOf(w.as.tenant, ASOF, w.a.id, w.b.id, w.c.id, w.to.id);
    const open = await errorOf(await w.removeRecord(w.toB.id, {}, api));
    expect(open.details).toMatchObject({ applications: [expect.objectContaining({ status: 'in_review' })] });
    expect(open.details).toMatchObject({ hiddenCount: 0 });
  });

  it('循环汇报：收回路径上人员所在部门的范围——不含其姓名、ID 与成环日期', async () => {
    const { w, yi } = await cycleWorld(database().db, 'f361-07b-live-cycle');
    const { rights, api } = revocableApi(w);
    rights.scope = scopeOf(w.as.tenant, ASOF, w.a.id, w.b.id);
    const refused = await w.removeRecord(w.toB.id, {}, api);
    const error = await errorOf(refused);
    expect(error).toMatchObject({ status: 400, details: { reason: 'REPORTING_CYCLE' } });
    for (const leaked of [SECRET_MANAGER, yi.id, '2026-09-15']) expect(error.text).not.toContain(leaked);

    // 对照：当前范围覆盖路径上的人员时给出完整路径
    rights.scope = scopeOf(w.as.tenant, ASOF, w.a.id, w.b.id, w.c.id);
    const open = await errorOf(await w.removeRecord(w.toB.id, {}, api));
    expect(open.status).toBe(400);
    expect(open.text).toContain(SECRET_MANAGER);
  });
});

describe('P2-3 档案删除的在途申请明细裁剪 status', () => {
  async function pendingWorld(label: string) {
    const w = await recordWorld(database().db, label);
    const application = await w.apply(w.subject.employee.id, '2026-10-20', { departmentId: w.c.id });
    return { w, application };
  }

  it('无 status 查看权：applications[] 不含 status，仍保留拒绝码、件数口径与可见字段', async () => {
    const { w, application } = await pendingWorld('f361-07b-status-hidden');
    const error = await refusedWith(w, w.toB.id, employmentFieldsWithout('status'));
    expect(error).toMatchObject({
      status: 409,
      details: { reason: 'EMPLOYMENT_PENDING_APPLICATION_EXISTS', hiddenCount: 0 },
    });
    const applications = error.details?.applications as Record<string, unknown>[];
    expect(applications).toHaveLength(1);
    expect(applications[0]).toMatchObject({ id: application.id, kind: 'transfer', effectiveDate: '2026-10-20' });
    expect(applications[0]).not.toHaveProperty('status');
    expect(error.text).not.toContain('in_review');
  });

  it('有 status 查看权：照常返回 status；通用 DELETE /businesses/:id 无 status 权时响应契约不变', async () => {
    const { w } = await pendingWorld('f361-07b-status-visible');
    const visible = await refusedWith(w, w.toB.id, {});
    expect(visible.details?.applications).toEqual([expect.objectContaining({ status: 'in_review' })]);

    const generic = await operator(w, employmentFieldsWithout('status'))(
      'DELETE',
      `/api/tenant/employment/businesses/${w.toB.id}`,
      { ifMatch: (await w.business(w.toB.id)).revision },
    );
    expect(await errorOf(generic)).toMatchObject({
      status: 409,
      details: { applications: [expect.objectContaining({ status: 'in_review' })] },
    });
  });
});
