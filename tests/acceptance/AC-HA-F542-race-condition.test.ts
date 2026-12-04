import { bootstrapTenantAdmin } from '@italent/api';
import {
  createUser,
  grantMembership,
  permissionGrants,
  permissionProfileApps,
  permissionProfileFields,
  permissionProfileObjects,
  permissionProfiles,
  sql,
  withTenant,
  type Db,
} from '@italent/db';
import { MODULE_OBJECTS, PERSONNEL_OBJECT } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { STRUCTURE_BASE, structureWorld, TODAY } from './AC-HA-13a-support.js';
import { BOARD } from './AC-HA-F542-real-support.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

/**
 * AC-HA-F542-race-condition 带条件的 B49 明细（F-608 候选复核）与名称披露必须读同一个快照。
 * 交错点：成员当时有任职查看权（候选复核通过、条件命中行已取出）却没有人员姓名披露权；
 * 名称披露开始之前，管理员撤掉任职查看权、再授予人员对象查看权 + 姓名字段权。
 * 只能出现两种一致结果：统一用前一快照（200，姓名为 null）或统一用后一快照（候选复核 403）；
 * 绝不能是“按前一快照放行条件命中行 + 按后一快照给姓名”的混合结果。
 * 交错沿用 AC-HA-F542-race 的“事务入口钩子”：先空跑一次数出一次请求开几个事务，再在最后一个事务开始前执行改动。
 */
const database = useTestDb();

interface Hook {
  count: number;
  at: number;
  fire?: () => Promise<void>;
}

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

/** 给用户授一个对象查看权（name 字段权按需），返回授权所在的 profileId。 */
async function grantObject(db: Db, tenantId: string, userId: string, objectCode: string, withName: boolean) {
  return withTenant(db, tenantId, async (tx) => {
    const code = `${objectCode}-${uniqueSuffix()}`;
    const [profile] = await tx.insert(permissionProfiles).values({ tenantId, code, name: code }).returning();
    const profileId = profile!.id;
    await tx.insert(permissionProfileApps).values({ tenantId, profileId, appCode: 'TenantBase' });
    await tx
      .insert(permissionProfileObjects)
      .values({ tenantId, profileId, objectCode, canCreate: false, canUpdate: false, canDelete: false });
    if (withName) {
      await tx
        .insert(permissionProfileFields)
        .values({ tenantId, profileId, objectCode, fieldCode: 'name', canView: true, canEdit: false });
    }
    await tx.insert(permissionGrants).values({ tenantId, profileId, userId });
    return profileId;
  });
}

async function scene(label: string) {
  const db = database().db;
  const world = await structureWorld(db, label);
  const dept = await world.org('甲部门');
  const category = await world.category('交错类别');
  const person = await world.hire('甲员工', {
    date: '2020-01-01',
    department: dept,
    fields: { employmentType: category.id },
  });
  const hook: Hook = { count: 0, at: 0 };
  const clock = () => new Date(`${TODAY}T01:00:00Z`);
  const api = tenantApi(hooked(db, hook), { authorize: undefined, clock });
  const admin = tenantApi(db, { authorize: undefined, clock });
  await bootstrapTenantAdmin(db, { tenantId: world.tenantId, userId: world.who.user }, cmd());

  /** 成员：看板查看权 + 任职查看权 + 覆盖甲部门的范围；没有人员 / 组织的对象权与姓名权。 */
  async function member() {
    const created = await createUser(db, { email: `f542-${uniqueSuffix()}@example.com`, displayName: 'F542' }, cmd());
    await grantMembership(db, { tenantId: world.tenantId, userId: created.id, expectedRevision: 0 }, cmd());
    await grantObject(db, world.tenantId, created.id, BOARD, false);
    const employment = await grantObject(db, world.tenantId, created.id, MODULE_OBJECTS.employmentRecord.code, false);
    const scope = await admin.request('PUT', `/api/tenant/permission/scopes/${created.id}/TenantBase`, {
      user: world.who.user,
      tenant: world.tenantId,
      ifMatch: 0,
      body: { kind: 'org_range', orgRanges: [{ orgId: dept.id, includeDescendants: true }] },
    });
    expect(scope.status, await scope.clone().text()).toBe(200);
    return { userId: created.id, employment };
  }
  const detail = (userId: string) =>
    api.request('GET', `${STRUCTURE_BASE}/components/6.01?asOf=${TODAY}&pageSize=50&employmentType=交错类别`, {
      user: userId,
      tenant: world.tenantId,
    });
  async function transactions() {
    const probe = await member();
    await detail(probe.userId); // 预热：平台层时区缓存等一次性查询不计入
    hook.count = 0;
    await detail(probe.userId);
    return hook.count;
  }
  /** 在最后一个事务开始前：撤任职查看权，授人员对象查看权 + 姓名字段权。 */
  async function interleave(own: Awaited<ReturnType<typeof member>>, revokeEmployment: boolean) {
    const last = await transactions();
    let fired = false;
    hook.at = last;
    hook.fire = async () => {
      fired = true;
      if (revokeEmployment) {
        await withTenant(db, world.tenantId, (tx) =>
          tx.execute(
            sql`UPDATE permission_grants SET status='revoked', revision=revision+1
              WHERE tenant_id=${world.tenantId} AND user_id=${own.userId} AND profile_id=${own.employment}`,
          ),
        );
      }
      await grantObject(db, world.tenantId, own.userId, PERSONNEL_OBJECT, true);
    };
    hook.count = 0;
    const response = await detail(own.userId);
    hook.at = 0;
    expect(fired, '钩子必须在最后一个事务之前触发过').toBe(true);
    return response;
  }
  return { person, member, interleave };
}

describe('真实授权器：带条件的明细，候选复核与名称披露不得跨快照拼接', () => {
  it('AC-HA-F542-26 撤任职查看权 + 新授姓名权交错：不得同时给出条件命中行和姓名', async () => {
    const s = await scene('f542-race-cond-revoke');
    const own = await s.member();
    const response = await s.interleave(own, true);
    const text = await response.clone().text();
    expect([200, 403], text).toContain(response.status);
    if (response.status === 200) {
      const { items } = (await response.json()) as { items: Record<string, unknown>[] };
      expect(items.map((item) => item.employeeName)).not.toContain('甲员工');
      for (const item of items) expect(item.employeeName).toBeNull();
    }
  });

  it('AC-HA-F542-27 正对照：任职查看权没撤、交错只新授姓名权：条件命中行照常，姓名按后一快照给', async () => {
    const s = await scene('f542-race-cond-keep');
    const own = await s.member();
    const response = await s.interleave(own, false);
    expect(response.status, await response.clone().text()).toBe(200);
    const { items } = (await response.json()) as { items: Record<string, unknown>[] };
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ employeeId: s.person.id });
    // 单快照实现里姓名披露权跟随候选复核同一快照（交错发生在事务之前，所以后一快照整体生效）
    expect(items[0]!.employeeName).toBe('甲员工');
  });
});
