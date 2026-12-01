import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  CONTRACT_BOARD_BASE,
  contractKit,
  managementScope,
  STRUCTURE_BASE,
  structureWorld,
  TODAY,
} from './AC-HA-13a-support.js';
import { MOVEMENT_BASE } from './AC-HA-13b-support.js';
import {
  ALL_SCOPE,
  disclosureAuthorizer,
  fullGrant,
  ORGANIZATION_OBJECT,
  PERSONNEL_OBJECT,
  type DisclosureGrants,
} from './AC-HA-F542-support.js';
import { tenantApi } from './support/tenant-api.js';

/**
 * AC-HA-F542 看板明细名称披露（DEC-961 / F-542）：B48 / B49 / B50 / B55 的明细（D）按“人员名称字段权 + 人员数据范围”
 * 披露 employeeName，按“组织名称字段权 + 组织数据范围”披露 organizationName；无字段权、范围外、撤权后一律只给 ID（名称为 null）。
 * 披露与否只取决于接收者的权限，不取决于明细来自哪个看板（同一个人在四个看板里同时披露或同时不披露）。
 */
const database = useTestDb();
const AS_OF = `asOf=${TODAY}`;
const DASH = '/api/tenant/analytics/hr-dashboard/indicators';

interface Item {
  id: string;
  employeeId: string | null;
  organizationId?: string | null;
  employeeName?: string | null;
  organizationName?: string | null;
}

let w: Awaited<ReturnType<typeof structureWorld>>;
let x: {
  inside: { id: string; name: string };
  outside: { id: string; name: string };
  a: { id: string };
  b: { id: string };
  company: { id: string };
};
const grants: DisclosureGrants = {};
const reset = () => {
  grants[PERSONNEL_OBJECT] = fullGrant();
  grants[ORGANIZATION_OBJECT] = fullGrant();
};
const NAMES = () => ({
  persons: new Map([
    [x.a.id, '甲员工'],
    [x.b.id, '乙员工'],
  ]),
  orgs: new Map([
    [x.inside.id, '甲部门'],
    [x.outside.id, '乙部门'],
  ]),
});

beforeAll(async () => {
  w = await structureWorld(database().db, 'f542');
  const inside = await w.org('甲部门');
  const outside = await w.org('乙部门');
  const a = await w.hire('甲员工', { date: '2020-01-01', department: inside });
  const b = await w.hire('乙员工', { date: '2020-01-01', department: outside });
  const k = await contractKit(w);
  const company = await k.master('companies', '合成法人');
  const type = await k.master('types', '劳动合同');
  for (const person of [a, b])
    await k.command({
      operation: 'create',
      employeeId: person.id,
      fields: {
        typeId: type.id,
        companyId: company.id,
        effectiveDate: '2026-06-01',
        endDate: '2026-12-31',
        termType: 'fixed',
        signingDate: '2026-06-01',
      },
    });
  x = { inside, outside, a, b, company };
}, 300_000);

const api = () =>
  tenantApi(database().db, { authorize: disclosureAuthorizer(grants), clock: () => new Date(`${TODAY}T01:00:00Z`) });
async function read(path: string): Promise<Item[]> {
  const response = await api().request('GET', `${path}${path.includes('?') ? '&' : '?'}pageSize=50`, {
    user: w.who.user,
    tenant: w.who.tenant,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { items: Item[] }).items;
}

const BOARDS = [
  { board: 'B48', path: () => `${DASH}/regularEmployees?${AS_OF}` },
  { board: 'B49', path: () => `${STRUCTURE_BASE}/components/6.01?${AS_OF}` },
  { board: 'B50', path: () => `${MOVEMENT_BASE}/components/6.25?${AS_OF}&group=2026-09` },
  {
    board: 'B55',
    path: () => `${CONTRACT_BOARD_BASE}/components/signByCompany?${AS_OF}&group=${x.company.id}`,
  },
] as const;

const people = (items: Item[]) => items.filter((item) => item.employeeId !== null);

describe.each(BOARDS)('$board 明细名称披露', ({ path }) => {
  it('AC-HA-F542-01 有名称字段权且在范围内：给出人员 / 组织名称，四个看板同一个人同一个名', async () => {
    reset();
    const items = people(await read(path()));
    expect(items.map((item) => item.employeeId).sort()).toEqual([x.a.id, x.b.id].sort());
    const names = NAMES();
    for (const item of items) {
      expect(item.employeeName, `${item.employeeId} 姓名`).toBe(names.persons.get(item.employeeId!));
      if (item.organizationId)
        expect(item.organizationName, `${item.organizationId} 组织名`).toBe(names.orgs.get(item.organizationId));
    }
  });

  it('AC-HA-F542-02 没有名称字段权：只给 ID，名称为 null，行数不变', async () => {
    reset();
    grants[PERSONNEL_OBJECT]!.fields = new Set(['email']);
    grants[ORGANIZATION_OBJECT]!.fields = new Set(['code']);
    const items = people(await read(path()));
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.employeeId).not.toBeNull();
      expect(item.employeeName, '无字段权不得披露姓名').toBeNull();
      if (item.organizationId !== undefined) expect(item.organizationName, '无字段权不得披露组织名').toBeNull();
    }
  });

  it('AC-HA-F542-03 范围外：范围内的给名称，范围外的只给 ID（看板本身看全部也一样）', async () => {
    reset();
    grants[PERSONNEL_OBJECT]!.scope = managementScope(w.tenantId, [x.inside.id]);
    grants[ORGANIZATION_OBJECT]!.scope = managementScope(w.tenantId, [x.inside.id]);
    const byEmployee = new Map(people(await read(path())).map((item) => [item.employeeId, item]));
    expect(byEmployee.get(x.a.id)?.employeeName).toBe('甲员工');
    expect(byEmployee.get(x.b.id)?.employeeName, '乙员工在人员范围外').toBeNull();
    const inside = byEmployee.get(x.a.id)!;
    const outside = byEmployee.get(x.b.id)!;
    if (inside.organizationId) expect(inside.organizationName).toBe('甲部门');
    if (outside.organizationId) expect(outside.organizationName, '乙部门在组织范围外').toBeNull();
  });

  it('AC-HA-F542-04 撤权后：同一用户再查，之前能看到的名称立即消失；对象查看权撤销同样如此', async () => {
    reset();
    expect((await read(path())).map((item) => item.employeeName)).toContain('甲员工');
    grants[PERSONNEL_OBJECT] = { ...fullGrant(), fields: new Set() };
    grants[ORGANIZATION_OBJECT] = { ...fullGrant(), canView: false, scope: ALL_SCOPE };
    for (const item of people(await read(path()))) {
      expect(item.employeeName).toBeNull();
      if (item.organizationId !== undefined) expect(item.organizationName).toBeNull();
    }
    reset();
    grants[PERSONNEL_OBJECT] = { ...fullGrant(), canView: false };
    for (const item of people(await read(path()))) expect(item.employeeName).toBeNull();
  });
});

describe('B48 组织类指标（部门负责人为空）', () => {
  const path = () => `${DASH}/departmentNoHead?${AS_OF}`;

  it('AC-HA-F542-05 明细 ID 是部门 ID：有组织名称字段权且在范围内给部门名，否则只给 ID', async () => {
    reset();
    const full = new Map((await read(path())).map((item) => [item.id, item.organizationName]));
    expect(full.get(x.inside.id)).toBe('甲部门');
    expect(full.get(x.outside.id)).toBe('乙部门');

    grants[ORGANIZATION_OBJECT]!.scope = managementScope(w.tenantId, [x.inside.id]);
    const scoped = new Map((await read(path())).map((item) => [item.id, item.organizationName]));
    expect(scoped.get(x.inside.id)).toBe('甲部门');
    expect(scoped.has(x.outside.id)).toBe(true);
    expect(scoped.get(x.outside.id)).toBeNull();

    reset();
    grants[ORGANIZATION_OBJECT]!.fields = new Set();
    for (const item of await read(path())) expect(item.organizationName).toBeNull();
  });
});
