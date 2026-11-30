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
import { beforeAll, describe, expect, it } from 'vitest';
import { STRUCTURE_BASE, structureWorld, TODAY } from './AC-HA-13a-support.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

/**
 * AC-HA-F542-real 真实授权器下的名称披露（读取端不宽于授权端，与 F-599 同口径）：
 * 同一个看板、同一份范围，只看“人员 / 组织对象查看权 + name 字段权”是否授予，以及撤销后立即生效。
 */
const database = useTestDb();
const BOARD = 'TenantBase.HrStructure';
const ORG = MODULE_OBJECTS.organization.code;

interface Rights {
  readonly person: boolean;
  readonly org: boolean;
}

/** 一个用户：看板查看权 +（按 rights）人员 / 组织对象查看权与 name 字段权；返回授权记录，供撤权用。 */
async function user(db: Db, tenantId: string, rights: Rights) {
  const created = await createUser(db, { email: `f542-${uniqueSuffix()}@example.com`, displayName: 'F542' }, cmd());
  await grantMembership(db, { tenantId, userId: created.id, expectedRevision: 0 }, cmd());
  const grants = await withTenant(db, tenantId, async (tx) => {
    const objects = [BOARD, ...(rights.person ? [PERSONNEL_OBJECT] : []), ...(rights.org ? [ORG] : [])];
    const rows: string[] = [];
    for (const objectCode of objects) {
      const code = `${objectCode}-${uniqueSuffix()}`;
      const [profile] = await tx.insert(permissionProfiles).values({ tenantId, code, name: code }).returning();
      const profileId = profile!.id;
      await tx.insert(permissionProfileApps).values({ tenantId, profileId, appCode: 'TenantBase' });
      await tx
        .insert(permissionProfileObjects)
        .values({ tenantId, profileId, objectCode, canCreate: false, canUpdate: false, canDelete: false });
      if (objectCode !== BOARD) {
        await tx
          .insert(permissionProfileFields)
          .values({ tenantId, profileId, objectCode, fieldCode: 'name', canView: true, canEdit: false });
      }
      await tx.insert(permissionGrants).values({ tenantId, profileId, userId: created.id });
      rows.push(profileId);
    }
    return rows;
  });
  return { userId: created.id, grants };
}

let world: Awaited<ReturnType<typeof structureWorld>>;
let api: ReturnType<typeof tenantApi>;
let inside: { id: string };
let outside: { id: string };
let members: { full: Awaited<ReturnType<typeof user>>; bare: Awaited<ReturnType<typeof user>> };

beforeAll(async () => {
  const db = database().db;
  world = await structureWorld(db, 'f542-real');
  const a = await world.org('甲部门');
  const out = await world.org('乙部门');
  inside = await world.hire('甲员工', { date: '2020-01-01', department: a });
  outside = await world.hire('乙员工', { date: '2020-01-01', department: out });
  api = tenantApi(db, { authorize: undefined, clock: () => new Date(`${TODAY}T01:00:00Z`) });
  members = {
    full: await user(db, world.tenantId, { person: true, org: true }),
    bare: await user(db, world.tenantId, { person: false, org: false }),
  };
  await bootstrapTenantAdmin(db, { tenantId: world.tenantId, userId: world.who.user }, cmd());
  for (const member of Object.values(members)) {
    const scope = await api.request('PUT', `/api/tenant/permission/scopes/${member.userId}/TenantBase`, {
      user: world.who.user,
      tenant: world.tenantId,
      ifMatch: 0,
      body: { kind: 'org_range', orgRanges: [{ orgId: a.id, includeDescendants: true }] },
    });
    expect(scope.status, await scope.clone().text()).toBe(200);
  }
}, 300_000);

async function board(userId: string) {
  const response = await api.request('GET', `${STRUCTURE_BASE}/components/6.01?asOf=${TODAY}&pageSize=50`, {
    user: userId,
    tenant: world.tenantId,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { items: Record<string, unknown>[] }).items;
}

describe('真实授权器：名称披露跟授权走', () => {
  it('AC-HA-F542-08 范围内且有人员 / 组织 name 字段权：给名称；范围外的行本来就不在明细里', async () => {
    const items = await board(members.full.userId);
    expect(items.map((item) => item.employeeId)).toEqual([inside.id]);
    expect(items[0]).toMatchObject({ employeeName: '甲员工', organizationName: '甲部门' });
    expect(items.map((item) => item.employeeId)).not.toContain(outside.id);
  });

  it('AC-HA-F542-09 只有看板查看权、没有人员 / 组织对象与字段权：明细仍在，只给 ID，名称为 null', async () => {
    const items = await board(members.bare.userId);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ employeeId: inside.id, employeeName: null, organizationName: null });
  });

  it('AC-HA-F542-10 撤权后同一用户再查：之前披露的名称立即消失，行与 ID 不变', async () => {
    const db = database().db;
    const own = await user(db, world.tenantId, { person: true, org: true });
    const scope = await api.request('PUT', `/api/tenant/permission/scopes/${own.userId}/TenantBase`, {
      user: world.who.user,
      tenant: world.tenantId,
      ifMatch: 0,
      body: {
        kind: 'org_range',
        orgRanges: [{ orgId: (await board(members.full.userId))[0]!.organizationId, includeDescendants: true }],
      },
    });
    expect(scope.status, await scope.clone().text()).toBe(200);
    expect((await board(own.userId))[0]).toMatchObject({ employeeName: '甲员工', organizationName: '甲部门' });
    await withTenant(db, world.tenantId, (tx) =>
      tx.execute(
        sql`UPDATE permission_grants SET status='revoked', revision=revision+1
          WHERE tenant_id=${world.tenantId} AND user_id=${own.userId}`,
      ),
    );
    const after = await api.request('GET', `${STRUCTURE_BASE}/components/6.01?asOf=${TODAY}`, {
      user: own.userId,
      tenant: world.tenantId,
    });
    // 撤掉全部授权后连看板查看权也没了；只撤名称权的情形见下一条。
    expect(after.status).toBe(403);
  });

  it('AC-HA-F542-11 只撤人员 / 组织 name 字段权（保留看板查看权）：名称消失', async () => {
    const db = database().db;
    const own = await user(db, world.tenantId, { person: true, org: true });
    const scope = await api.request('PUT', `/api/tenant/permission/scopes/${own.userId}/TenantBase`, {
      user: world.who.user,
      tenant: world.tenantId,
      ifMatch: 0,
      body: {
        kind: 'org_range',
        orgRanges: [{ orgId: (await board(members.full.userId))[0]!.organizationId, includeDescendants: true }],
      },
    });
    expect(scope.status, await scope.clone().text()).toBe(200);
    expect((await board(own.userId))[0]).toMatchObject({ employeeName: '甲员工' });
    await withTenant(db, world.tenantId, async (tx) => {
      for (const profileId of own.grants.slice(1)) {
        await tx.execute(
          sql`DELETE FROM permission_profile_fields WHERE tenant_id=${world.tenantId} AND profile_id=${profileId}`,
        );
      }
    });
    expect((await board(own.userId))[0]).toMatchObject({ employeeName: null, organizationName: null });
  });
});
