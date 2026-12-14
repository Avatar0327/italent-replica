import { eq, permissionAdminGrantableProfiles, permissionAdmins, sql, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { addMember, BASE, createProfile, seedPermissionWorld } from './AC-PRM-support.js';
import { type HeldLockSpec, settledOrBlocked, withHeldLock } from './support/pg-interleave.js';

const db = useTestDb();
const path = `${BASE}/admins`;

// 甲兼任系统管理员与审计管理员（审计管理员的可授权集合含系统管理员）；乙是被编辑的系统管理员。
async function setup() {
  const w = await seedPermissionWorld(db().db);
  const jia = await addMember(w, 'jia');
  const yi = await addMember(w, 'yi');
  const p = await createProfile(w, 'ProfileP');
  const appoint = async (userId: string, role: string) => {
    const res = await w.api.request('POST', path, {
      ...w.asAdmin,
      body: { userId, role, grantableAdminRoles: ['system_admin'], grantableProfileIds: [p.id] },
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const jiaSystem = await appoint(jia.id, 'system_admin');
  await appoint(jia.id, 'audit_admin');
  const target = await appoint(yi.id, 'system_admin');
  const asJia = { ...w.asAdmin, user: jia.id };
  const put = (key?: string) => () =>
    w.api.request('PUT', `${path}/${target}`, {
      ...asJia,
      ifMatch: 1,
      idempotencyKey: key,
      body: { grantableAdminRoles: [], grantableProfileIds: [] },
    });
  const revoke = () => w.api.request('POST', `${path}/${jiaSystem}/revoke`, { ...w.asAdmin, ifMatch: 1 });
  const state = () =>
    withTenant(w.db, w.tenant.id, async (tx) => {
      const [row] = await tx.select().from(permissionAdmins).where(eq(permissionAdmins.id, target));
      const profiles = await tx
        .select()
        .from(permissionAdminGrantableProfiles)
        .where(eq(permissionAdminGrantableProfiles.adminId, target));
      return { revision: row?.revision, profiles: profiles.length };
    });
  // 撤销已改完记录后在 outbox 写入处被挡住，PUT 随后排在其后（PGlite 单连接按顺序执行）。
  const behindRevoke = async (...requests: (() => Promise<Response>)[]) => {
    if (testDbMode() === 'pglite') {
      const statuses = [];
      for (const run of requests) statuses.push((await run()).status);
      return statuses;
    }
    const lock: HeldLockSpec = {
      run: (fn) => withTenant(w.db, w.tenant.id, fn),
      take: (tx) => tx.execute(sql`LOCK TABLE permission_outbox IN SHARE MODE`),
    };
    // 台账重放若不走守卫就不会排队：只等“请求结束或排满”，结论只看最终状态码。
    return withHeldLock(lock, async ({ track, release }) => {
      const started: Promise<Response>[] = [];
      for (const [index, request] of requests.entries()) {
        started.push(track(request()));
        await settledOrBlocked(w.db, started[index]!, index + 1);
      }
      await release();
      return (await Promise.all(started)).map((r) => r.status);
    });
  };
  return { ...w, put, revoke, state, behindRevoke };
}

it('AC-PRM-F657 撤权后排队的 PUT 返回 403，集合与版本不变', async () => {
  const w = await setup();
  expect(await w.behindRevoke(w.revoke, w.put())).toEqual([200, 403]);
  expect(await w.state()).toEqual({ revision: 1, profiles: 1 });
});

it('AC-PRM-F657 PUT 台账重放同样在撤权后拒绝', async () => {
  const w = await setup();
  expect((await w.put('same-key')()).status).toBe(200);
  expect(await w.behindRevoke(w.revoke, w.put('same-key'))).toEqual([200, 403]);
  expect(await w.state()).toEqual({ revision: 2, profiles: 0 });
});
