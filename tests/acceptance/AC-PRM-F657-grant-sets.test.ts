import { bootstrapTenantAdmin } from '@italent/api';
import { and, eq, grantMembership, permissionAdmins, permissionProfiles, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import { advisoryLock, asUuid, tryAdvisoryLock } from '../../apps/api/src/advisory-lock.js';
import { addMember, BASE, createProfile, seedPermissionWorld } from './AC-PRM-support.js';
import { reasonOf } from './AC-PRM-users-support.js';
import { backfill, HR, legacyWorld } from './support/f061.js';
import { PLATFORM } from './support/platform-api.js';
import { cmd } from './support/tenant-api.js';
import { settledOrBlocked, withHeldLock } from './support/pg-interleave.js';

const db = useTestDb();
const pg = it.runIf(testDbMode() === 'pg');
const path = `${BASE}/admins`;

async function setup() {
  const w = await seedPermissionWorld(db().db);
  const actor = await addMember(w, 'actor');
  const target = await addMember(w, 'target');
  const p = await createProfile(w, 'ProfileP');
  const role = 'system_admin';
  const initial = await w.api.request('POST', path, {
    ...w.asAdmin,
    body: { userId: actor.id, role, grantableAdminRoles: [role], grantableProfileIds: [] },
  });
  expect(initial.status).toBe(201);
  const { id } = (await initial.json()) as { id: string };
  const put = () =>
    w.api.request('PUT', `${path}/${id}`, {
      ...w.asAdmin,
      ifMatch: 1,
      body: { grantableAdminRoles: [], grantableProfileIds: [p.id] },
    });
  const appoint = (user = actor.id) =>
    w.api.request('POST', path, {
      ...w.asAdmin,
      user,
      body: { userId: target.id, role, grantableAdminRoles: [], grantableProfileIds: [p.id] },
    });
  const active = () =>
    withTenant(w.db, w.tenant.id, (tx) =>
      tx
        .select()
        .from(permissionAdmins)
        .where(and(eq(permissionAdmins.userId, target.id), eq(permissionAdmins.status, 'active'))),
    );
  return {
    ...w,
    put,
    appoint,
    active,
    p,
    key: ['permission.admin.revoke:', asUuid(w.tenant.id.toUpperCase())] as const,
  };
}

it('AC-PRM-F657 编辑前后两个完整版本都不能转授系统管理员和 P', async () => {
  const w = await setup();
  expect(await reasonOf(await w.appoint())).toMatchObject({ status: 403, reason: 'PROFILE_NOT_GRANTABLE' });
  expect((await w.put()).status).toBe(200);
  expect(await reasonOf(await w.appoint())).toMatchObject({ status: 403, reason: 'ADMIN_ROLE_NOT_GRANTABLE' });
  expect(await w.active()).toHaveLength(0);
});

pg('AC-PRM-F657 读完角色即发真实 PUT，任命不得拼接旧角色和新业务身份', async () => {
  const w = await setup();
  // 只暂停已执行的真实 SELECT，不替换查询结果。旧版在第二次读取前提交 PUT，新版 PUT 必须等到任命结束。
  type Query = { getQuery(): { sql: string }; execute(...args: unknown[]): Promise<unknown> };
  const proto: Query = Object.getPrototypeOf(w.db.select().from(permissionAdmins).prepare('f657'));
  const execute = proto.execute;
  let edit: Promise<Response> | undefined;
  let state: string | undefined;
  let together = false;
  const spy = vi.spyOn(proto, 'execute').mockImplementation(async function (this: Query, ...args) {
    const rows = await execute.apply(this, args);
    const sql = this.getQuery().sql;
    if (!edit && /select.*permission_admin_grantable_roles/is.test(sql)) {
      together = sql.includes('permission_admin_grantable_profiles');
      edit = w.put();
      state = await settledOrBlocked(w.db, edit, 1);
    }
    return rows;
  });
  try {
    const result = await w.appoint();
    expect((await edit)?.status).toBe(200);
    expect({ status: result.status, count: (await w.active()).length, state, together }).toEqual({
      status: 403,
      count: 0,
      state: 'blocked',
      together: true,
    });
  } finally {
    spy.mockRestore();
    await edit;
  }
});

pg('AC-PRM-F657 / F-491 大写租户锁后依次排入 PUT 和任命，无死锁且只见编辑后版本', async () => {
  const w = await setup();
  await withHeldLock(
    {
      run: (fn) => withTenant(w.db, w.tenant.id, fn),
      take: (tx) => advisoryLock(tx, ...w.key),
    },
    async ({ track, release }) => {
      const put = track(w.put());
      expect(await settledOrBlocked(w.db, put, 1)).toBe('blocked');
      const post = track(w.appoint());
      expect(await settledOrBlocked(w.db, post, 2)).toBe('blocked');
      await release();
      expect((await put).status).toBe(200);
      expect(await reasonOf(await post)).toMatchObject({ status: 403, reason: 'ADMIN_ROLE_NOT_GRANTABLE' });
      expect(await w.active()).toHaveLength(0);
    },
  );
});

pg('AC-PRM-F657 PUT 与任命等待业务身份行时均未持有管理员锁', async () => {
  const w = await setup();
  await withHeldLock(
    {
      run: (fn) => withTenant(w.db, w.tenant.id, fn),
      take: (tx) => tx.select().from(permissionProfiles).where(eq(permissionProfiles.id, w.p.id)).for('update'),
      afterRelease: async (tx) => {
        expect(await tryAdvisoryLock(tx, ...w.key)).toBe(true);
      },
    },
    async ({ track, release }) => {
      const put = track(w.put());
      expect(await settledOrBlocked(w.db, put, 1)).toBe('blocked');
      const post = track(w.appoint(w.admin.id));
      expect(await settledOrBlocked(w.db, post, 2)).toBe('blocked');
      await release();
      expect((await put).status).toBe(200);
      expect((await post).status).toBe(201);
    },
  );
});

pg.each(['bootstrap', 'standard-profiles', 'seeds'])('AC-PRM-F657 %s 写授权集也须等待管理员锁', async (source) => {
  const w = await legacyWorld(db().db, 'f657c', [], [HR.code]);
  const { tenantId } = w;
  if (source === 'bootstrap')
    await grantMembership(w.db, { tenantId, userId: w.operator.id, expectedRevision: 0 }, cmd());
  await withHeldLock(
    {
      run: (fn) => withTenant(w.db, tenantId, fn),
      take: (tx) => advisoryLock(tx, 'permission.admin.revoke:', asUuid(tenantId)),
    },
    async ({ track, release }) => {
      const run = async () => {
        if (source === 'bootstrap') {
          const admin = await bootstrapTenantAdmin(w.db, { tenantId, userId: w.operator.id }, cmd());
          return admin.role;
        }
        const response =
          source === 'seeds'
            ? await backfill(w)
            : await w.api.request('POST', `${PLATFORM}/tenants/${tenantId}/standard-profiles/backfill`, {
                user: w.operator.id,
                body: {},
              });
        return response.status;
      };
      const writing = track(run());
      expect(await settledOrBlocked(w.db, writing, 1)).toBe('blocked');
      await release();
      expect(await writing).toBe(source === 'bootstrap' ? 'tenant_admin' : 200);
    },
  );
});
