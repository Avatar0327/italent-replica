import { bootstrapTenantAdmin } from '@italent/api';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { STRUCTURE_BASE, structureWorld, TODAY } from './AC-HA-13a-support.js';
import { ORG, PERSONNEL_OBJECT, user } from './AC-HA-F542-real-support.js';
import { cmd, tenantApi } from './support/tenant-api.js';

/**
 * AC-HA-F542-real-scope 真实授权器下，人员范围与组织范围分别收窄：看板的行与 ID 不变（行由看板自己的范围决定），
 * 只有对应那一侧的名称变 null——人员名称跟人员列表范围，组织名称跟组织详情页范围（与组织详情接口同口径）。
 * 收窄用“范围策略”：使用用户（创建人）规则，而成员不是任何一个人员 / 组织的创建人。
 * 范围策略没有撤销入口（规则清空即空范围），所以两种收窄各用一个独立的租户场景。
 */
const database = useTestDb();
const POLICIES = '/api/tenant/permission/scope-policies/TenantBase';

async function scene(label: string) {
  const db = database().db;
  const world = await structureWorld(db, label);
  const dept = await world.org('甲部门');
  const person = await world.hire('甲员工', { date: '2020-01-01', department: dept });
  const api = tenantApi(db, { authorize: undefined, clock: () => new Date(`${TODAY}T01:00:00Z`) });
  const member = await user(db, world.tenantId, { person: true, org: true });
  await bootstrapTenantAdmin(db, { tenantId: world.tenantId, userId: world.who.user }, cmd());
  const scope = await api.request('PUT', `/api/tenant/permission/scopes/${member.userId}/TenantBase`, {
    user: world.who.user,
    tenant: world.tenantId,
    ifMatch: 0,
    body: { kind: 'org_range', orgRanges: [{ orgId: dept.id, includeDescendants: true }] },
  });
  expect(scope.status, await scope.clone().text()).toBe(200);

  async function narrow(object: string, page: 'list' | 'detail') {
    const response = await api.request('PUT', `${POLICIES}/${object}/page/${object}.${page}`, {
      user: world.who.user,
      tenant: world.tenantId,
      ifMatch: 0,
      body: { rules: [{ dimension: 'using_user' }] },
    });
    expect(response.status, await response.clone().text()).toBe(200);
  }
  async function rows() {
    const response = await api.request('GET', `${STRUCTURE_BASE}/components/6.01?asOf=${TODAY}&pageSize=50`, {
      user: member.userId,
      tenant: world.tenantId,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return ((await response.json()) as { items: Record<string, unknown>[] }).items;
  }
  return { dept, person, narrow, rows };
}

describe('真实授权器：人员 / 组织范围分别收窄', () => {
  it('AC-HA-F542-22 只收窄人员列表范围：行与 ID 不变，只有姓名为 null，组织名称照给', async () => {
    const s = await scene('f542-real-person');
    expect(await s.rows()).toMatchObject([
      { employeeId: s.person.id, organizationId: s.dept.id, employeeName: '甲员工', organizationName: '甲部门' },
    ]);
    await s.narrow(PERSONNEL_OBJECT, 'list');
    expect(await s.rows()).toMatchObject([
      { employeeId: s.person.id, organizationId: s.dept.id, employeeName: null, organizationName: '甲部门' },
    ]);
  });

  it('AC-HA-F542-23 只收窄组织详情范围（创建人规则）：行与 ID 不变，只有组织名称为 null，姓名照给', async () => {
    const s = await scene('f542-real-org');
    await s.narrow(ORG, 'detail');
    expect(await s.rows()).toMatchObject([
      { employeeId: s.person.id, organizationId: s.dept.id, employeeName: '甲员工', organizationName: null },
    ]);
  });
});
