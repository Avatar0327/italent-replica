import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { managementScope, STRUCTURE_BASE, structureWorld, TODAY } from './AC-HA-13a-support.js';
import {
  ALL_SCOPE,
  disclosureAuthorizer,
  fullGrant,
  ORGANIZATION_OBJECT,
  PERSONNEL_OBJECT,
  scopeQueries,
  type DisclosureGrants,
} from './AC-HA-F542-support.js';
import { tenantApi } from './support/tenant-api.js';

/**
 * AC-HA-F542 第 2 轮：组织名称跟“组织详情页”的范围走（含创建人规则）；
 * 披露权 / 要查的 ID 不具备时根本不解析人员 / 组织范围——范围解析失败（413）只让名称变 null，不拖垮明细行。
 */
const database = useTestDb();
const BOARD = 'TenantBase.HrStructure';
const grants: DisclosureGrants = {};
const reset = () => {
  grants[PERSONNEL_OBJECT] = fullGrant();
  grants[ORGANIZATION_OBJECT] = fullGrant();
  delete grants[BOARD];
  scopeQueries.length = 0;
};

interface Item {
  employeeId: string | null;
  organizationId: string | null;
  employeeName: string | null;
  organizationName: string | null;
}
let w: Awaited<ReturnType<typeof structureWorld>>;
let x: { inside: { id: string }; outside: { id: string }; a: { id: string }; b: { id: string } };

beforeAll(async () => {
  w = await structureWorld(database().db, 'f542-scope');
  const inside = await w.org('甲部门');
  const outside = await w.org('乙部门');
  const a = await w.hire('甲员工', { date: '2020-01-01', department: inside });
  const b = await w.hire('乙员工', { date: '2020-01-01', department: outside });
  x = { inside, outside, a, b };
}, 300_000);

async function read(asOf = TODAY): Promise<{ status: number; items: Item[] }> {
  const api = tenantApi(database().db, {
    authorize: disclosureAuthorizer(grants),
    clock: () => new Date(`${TODAY}T01:00:00Z`),
  });
  const response = await api.request('GET', `${STRUCTURE_BASE}/components/6.01?asOf=${asOf}&pageSize=50`, {
    user: w.who.user,
    tenant: w.who.tenant,
  });
  const body = (await response.json()) as { items?: Item[] };
  return { status: response.status, items: body.items ?? [] };
}
const orgName = (items: Item[], id: string) => items.find((item) => item.organizationId === id)?.organizationName;
const creatorScope = (creatorId: string) => ({
  ...EMPTY_SCOPE,
  hasDataPermission: true,
  terms: [{ dimension: 'using_user' as const, orgIds: [], personIds: [], creatorId }],
});

describe('P2-1 组织名称跟组织详情页的范围（含创建人规则）', () => {
  it('AC-HA-F542-12 详情页 404 的组织不给名称：详情范围为空而列表范围是全部，名称仍为 null、行不变', async () => {
    reset();
    grants[ORGANIZATION_OBJECT]!.detailScope = EMPTY_SCOPE;
    const { status, items } = await read();
    expect(status).toBe(200);
    expect(items.map((item) => item.employeeId).sort()).toEqual([x.a.id, x.b.id].sort());
    expect(orgName(items, x.inside.id)).toBeNull();
    expect(orgName(items, x.outside.id)).toBeNull();
  });

  it('AC-HA-F542-13 详情范围只含甲部门（列表范围是全部）：只给甲部门名称', async () => {
    reset();
    grants[ORGANIZATION_OBJECT]!.detailScope = managementScope(w.tenantId, [x.inside.id]);
    const { items } = await read();
    expect(orgName(items, x.inside.id)).toBe('甲部门');
    expect(orgName(items, x.outside.id)).toBeNull();
  });

  it('AC-HA-F542-14 创建人规则：详情范围按“使用用户”命中创建人 → 给名称；别人创建 → null（列表范围为空也一样）', async () => {
    reset();
    grants[ORGANIZATION_OBJECT]!.scope = EMPTY_SCOPE;
    grants[ORGANIZATION_OBJECT]!.detailScope = creatorScope(w.who.user);
    expect(orgName((await read()).items, x.inside.id)).toBe('甲部门');
    grants[ORGANIZATION_OBJECT]!.detailScope = creatorScope(randomUUID());
    const other = (await read()).items;
    expect(other).toHaveLength(2);
    expect(orgName(other, x.inside.id)).toBeNull();
  });
});

describe('P2-3 没有披露权 / 没有要查的 ID 就不解析范围；范围解析失败只让名称为 null', () => {
  const nameScopes = () =>
    scopeQueries.filter((query) => [PERSONNEL_OBJECT, ORGANIZATION_OBJECT].includes(query.objectCode ?? ''));

  it('AC-HA-F542-16 人员 / 组织范围解析抛 413：明细行照常 200，名称为 null', async () => {
    reset();
    grants[PERSONNEL_OBJECT]!.scopeFails = true;
    grants[ORGANIZATION_OBJECT]!.scopeFails = true;
    const { status, items } = await read();
    expect(status).toBe(200);
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.employeeId).not.toBeNull();
      expect(item.employeeName).toBeNull();
      expect(item.organizationName).toBeNull();
    }
  });

  it('AC-HA-F542-17 没有对象查看权 / 没有 name 字段权：不解析该对象的范围（即使解析会失败），行照常', async () => {
    reset();
    grants[PERSONNEL_OBJECT] = { ...fullGrant(), canView: false, scopeFails: true };
    grants[ORGANIZATION_OBJECT] = { ...fullGrant(), fields: new Set(['code']), scopeFails: true };
    const { status, items } = await read();
    expect(status).toBe(200);
    expect(items).toHaveLength(2);
    expect(items.every((item) => item.employeeName === null && item.organizationName === null)).toBe(true);
    expect(nameScopes(), '无权披露时不应解析人员 / 组织范围').toEqual([]);
  });

  it('AC-HA-F542-18 明细没有行（没有要查的 ID）：不解析人员 / 组织范围', async () => {
    reset();
    grants[BOARD] = { ...fullGrant(), scope: EMPTY_SCOPE };
    const { status, items } = await read();
    expect(status).toBe(200);
    expect(items).toEqual([]);
    expect(nameScopes()).toEqual([]);
  });

  it('AC-HA-F542-19 对照：披露权齐全且有行时确实解析了人员列表范围与组织详情范围', async () => {
    reset();
    grants[PERSONNEL_OBJECT]!.scope = ALL_SCOPE;
    await read();
    expect(nameScopes()).toEqual(
      expect.arrayContaining([
        { objectCode: PERSONNEL_OBJECT, pageCode: `${PERSONNEL_OBJECT}.list` },
        { objectCode: ORGANIZATION_OBJECT, pageCode: `${ORGANIZATION_OBJECT}.detail` },
      ]),
    );
  });
});
