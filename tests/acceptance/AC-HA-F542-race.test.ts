import { bootstrapTenantAdmin } from '@italent/api';
import type { Db } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { STRUCTURE_BASE, structureWorld, TODAY } from './AC-HA-13a-support.js';
import { user } from './AC-HA-F542-real-support.js';
import { cmd, tenantApi } from './support/tenant-api.js';

/**
 * AC-HA-F542-race 真实授权器下，撤权与调动交错：名称披露的对象权、字段权、数据范围与取名查询必须读同一个快照。
 * 交错点：看板明细行已取出（员工当时在乙部门、成员范围含甲 + 乙），名称披露开始之前——管理员把成员的范围改到丙，
 * HR 同时把员工从乙调入甲。名称必须按“改后的范围 + 改后的任职”判，不能拿改前缓存的范围去匹配改后的任职。
 * 交错用“事务入口钩子”实现：先空跑一次数出一次请求开几个事务，再在最后一个事务开始前执行改动。
 * F-542 合 main 返工后明细行与名称披露在同一个只读快照事务里，最后一个事务就是它：改动整体先于快照，
 * 行的组织、名称、范围读到同一份“改后”状态（行与名称不得一份改前、一份改后）。带条件的跨快照见 AC-HA-F542-race-condition。
 */
const database = useTestDb();

interface Hook {
  count: number;
  at: number;
  fire?: () => Promise<void>;
}

/** 只包 `db.transaction`：数事务入口，到第 at 个事务开始前先执行 fire；其余成员原样透传。 */
function hooked(db: Db, hook: Hook): Db {
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      if (prop !== 'transaction') return value.bind(target) as unknown;
      return async (...args: unknown[]) => {
        hook.count += 1;
        if (hook.count === hook.at) await hook.fire?.();
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

async function scene(label: string) {
  const db = database().db;
  const world = await structureWorld(db, label);
  const [a, b, c] = [await world.org('甲部门'), await world.org('乙部门'), await world.org('丙部门')];
  const person = await world.hire('乙员工', { date: '2020-01-01', department: b });
  const hook: Hook = { count: 0, at: 0 };
  const clock = () => new Date(`${TODAY}T01:00:00Z`);
  const api = tenantApi(hooked(db, hook), { authorize: undefined, clock });
  const admin = tenantApi(db, { authorize: undefined, clock });
  await bootstrapTenantAdmin(db, { tenantId: world.tenantId, userId: world.who.user }, cmd());

  const roots = (...orgs: { id: string }[]) => ({
    kind: 'org_range',
    orgRanges: orgs.map((org) => ({ orgId: org.id, includeDescendants: true })),
  });
  async function putScope(userId: string, ifMatch: number, ...orgs: { id: string }[]) {
    const response = await admin.request('PUT', `/api/tenant/permission/scopes/${userId}/TenantBase`, {
      user: world.who.user,
      tenant: world.tenantId,
      ifMatch,
      body: roots(...orgs),
    });
    expect(response.status, await response.clone().text()).toBe(200);
  }
  /** 成员：看板查看权 + 人员 / 组织名称字段权，范围含甲 + 乙。 */
  async function member() {
    const created = await user(db, world.tenantId, { person: true, org: true });
    await putScope(created.userId, 0, a, b);
    return created.userId;
  }
  async function rows(userId: string) {
    const response = await api.request('GET', `${STRUCTURE_BASE}/components/6.01?asOf=${TODAY}&pageSize=50`, {
      user: userId,
      tenant: world.tenantId,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return ((await response.json()) as { items: Record<string, unknown>[] }).items;
  }
  /** 空跑一次，数出一次明细请求开了几个事务（最后一个是名称披露）。 */
  async function transactions() {
    const probe = await member();
    await rows(probe); // 预热：平台层时区缓存等一次性查询不计入
    hook.count = 0;
    await rows(probe);
    return hook.count;
  }
  /** 在最后一个事务（取行 + 名称披露共用的快照）开始前：成员范围改为 narrowTo（首次写入后修订号为 1），员工从乙调入甲。 */
  async function interleave(userId: string, ...narrowTo: { id: string }[]) {
    const last = await transactions();
    let fired = false;
    hook.at = last;
    hook.fire = async () => {
      fired = true;
      await putScope(userId, 1, ...narrowTo);
      await world.session.business(
        person.id,
        { kind: 'transfer', mode: 'direct', effectiveDate: '2026-09-01', fields: { departmentId: a.id } },
        (await world.session.getEmployee(person.id)).revision,
      );
    };
    hook.count = 0;
    const items = await rows(userId);
    hook.at = 0;
    expect(fired, '钩子必须在最后一个事务之前触发过').toBe(true);
    return items;
  }
  return { a, b, c, person, member, interleave };
}

describe('真实授权器：撤权与调动交错，名称披露读同一个快照', () => {
  it('AC-HA-F542-24 范围改到丙、员工调入甲：行与名称同读改后快照，姓名与组织名称都是 null', async () => {
    const s = await scene('f542-race-revoke');
    const userId = await s.member();
    const items = await s.interleave(userId, s.c);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      employeeId: s.person.id,
      organizationId: s.a.id,
      employeeName: null,
      organizationName: null,
    });
  });

  it('AC-HA-F542-25 正对照：交错后范围仍含甲 + 乙（权限没撤）：姓名与组织名称照常给', async () => {
    const s = await scene('f542-race-keep');
    const userId = await s.member();
    const items = await s.interleave(userId, s.a, s.b);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      employeeId: s.person.id,
      organizationId: s.a.id,
      employeeName: '乙员工',
      organizationName: '甲部门',
    });
  });
});
