import { eq, getUser, grantMembership, setUserStatus, sql, users, withPlatform, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { addMember, BASE, type PermissionWorld, seedPermissionWorld } from './AC-PRM-support.js';
import { getTenantUser, memberWithAdminRole, reasonOf } from './AC-PRM-users-support.js';
import { type HeldLockSpec, queueBehind } from './support/pg-interleave.js';
import { cmd } from './support/tenant-api.js';

const db = useTestDb();
const last = { status: 409, code: 'CONFLICT', reason: 'LAST_TENANT_ADMIN' };
const disable = (w: PermissionWorld, userId: string) =>
  setUserStatus(w.db, { userId, status: 'disabled', expectedRevision: 1 }, cmd());
const appoint = (w: PermissionWorld, userId: string) =>
  w.api.request('POST', `${BASE}/admins`, {
    ...w.asAdmin,
    body: { userId, role: 'tenant_admin', grantableAdminRoles: [], grantableProfileIds: [] },
  });

async function setup() {
  const w = await seedPermissionWorld(db().db);
  const { user } = await memberWithAdminRole(w, 'tenant_admin');
  const { as } = await memberWithAdminRole(w, 'user_admin');
  const revoke = () =>
    w.api.request('POST', `${BASE}/admins/${w.adminRecord.id}/revoke`, { ...w.asAdmin, ifMatch: 1 }).then(reasonOf);
  const invalidate = (action: string, target = user.id) =>
    w.api
      .request('POST', `${BASE}/users/${target}/${action}`, {
        ...as,
        ifMatch: 1,
        body: action === 'status' ? { status: 'disabled' } : undefined,
      })
      .then(reasonOf);
  return { ...w, user, revoke, invalidate };
}

// 真 PG 依次确认每条命令新增一个等锁会话。PGlite 只验证相同顺序下的业务结果。
async function ordered(w: PermissionWorld, lock: HeldLockSpec, ...requests: (() => Promise<unknown>)[]) {
  if (testDbMode() === 'pglite') {
    const results = [];
    for (const run of requests) results.push(await run());
    return results;
  }
  return (await queueBehind(lock, w.db, requests)).map((r) => {
    if (r.status === 'rejected') throw r.reason;
    return r.value;
  });
}

it.each(['status', 'remove'])('AC-PRM-F657 自撤提交后，排队的 %s 不得使最后一人失效', async (action) => {
  const w = await setup();
  const lock: HeldLockSpec = {
    run: (fn) => withTenant(w.db, w.tenant.id, fn),
    take: (tx) => tx.execute(sql`LOCK TABLE permission_outbox IN SHARE MODE`),
  };
  expect(await ordered(w, lock, w.revoke, () => w.invalidate(action))).toMatchObject([{ status: 200 }, last]);
  expect(await getTenantUser({ ...w, asAdmin: { ...w.asAdmin, user: w.user.id } }, w.user.id)).toMatchObject({
    membershipStatus: 'active',
    membershipRevision: 1,
  });
});

it.each(['status', 'remove', 'global'])('AC-PRM-F657 %s 先等账号锁，自撤与任命必须排在其后', async (action) => {
  const w = await setup();
  const next = await addMember(w, 'next');
  const lock: HeldLockSpec = {
    run: (fn) => withPlatform(w.db, fn),
    take: (tx) => tx.select().from(users).where(eq(users.id, w.user.id)).for('no key update'),
  };
  const first = () => (action === 'global' ? disable(w, w.user.id) : w.invalidate(action));
  const results = await ordered(w, lock, first, w.revoke, () => appoint(w, next.id).then(reasonOf));
  expect(results).toMatchObject([{ status: action === 'global' ? 'disabled' : 200 }, last, { status: 201 }]);
});

it('AC-PRM-F657 已停用账号不能计入有效人数', async () => {
  const w = await setup();
  await disable(w, w.user.id);
  expect(await w.invalidate('remove', w.admin.id)).toEqual(last);
});

it('AC-PRM-F657 全局停用须保护每个租户，有其他管理员后可停用', async () => {
  const w = await seedPermissionWorld(db().db);
  const other = await seedPermissionWorld(w.db, 'other');
  const userId = w.admin.id;
  await grantMembership(w.db, { tenantId: other.tenant.id, userId, expectedRevision: 0 }, cmd());
  expect((await appoint(other, userId)).status).toBe(201);
  await expect(disable(w, userId)).rejects.toMatchObject({ details: { reason: last.reason } });
  expect((await getUser(w.db, userId))?.status).toBe('active');
  await memberWithAdminRole(w, 'tenant_admin');
  expect((await disable(w, userId)).status).toBe('disabled');
});
