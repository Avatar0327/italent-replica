import { routeManifest } from '@italent/api';
import {
  auditEvents,
  eq,
  permissionAdmins,
  sql,
  tenantMemberships,
  users,
  withPlatform,
  withTenant,
} from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { advisoryLock, asUuid } from '../../apps/api/src/advisory-lock.js';
import { addMember, BASE, seedPermissionWorld } from './AC-PRM-support.js';
import { type HeldLockSpec, queueBehind } from './support/pg-interleave.js';

const db = useTestDb();
const path = `${BASE}/admins`;

async function setup(role = 'system_admin') {
  const w = await seedPermissionWorld(db().db);
  const { id: userId } = await addMember(w, 'second');
  const body = { userId, role, grantableAdminRoles: [role], grantableProfileIds: [] };
  const appoint = (as = w.asAdmin, target = userId, idempotencyKey?: string) =>
    w.api.request('POST', path, { ...as, body: { ...body, userId: target }, idempotencyKey });
  const created = await appoint();
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const second = { ...w.asAdmin, user: userId };
  const revoke = (target = id, as = w.asAdmin, ifMatch = 1, idempotencyKey?: string) =>
    w.api.request('POST', `${path}/${target}/revoke`, { ...as, ifMatch, idempotencyKey });
  const rows = () => withTenant(w.db, w.tenant.id, (tx) => tx.select().from(permissionAdmins));
  // 撤销已改完记录，写 outbox 时被独立连接挡住；每发一个请求都要观察到新增一个等锁会话。
  const behindRevoke = (...requests: Request[]) =>
    queued(
      w.db,
      {
        run: (fn) => withTenant(w.db, w.tenant.id, fn),
        take: (tx) => tx.execute(sql`LOCK TABLE permission_outbox IN SHARE MODE`),
      },
      requests,
    );
  return { ...w, second, id, appoint, revoke, rows, behindRevoke };
}

type Request = () => Promise<Response>;
async function queued(database: ReturnType<typeof db>['db'], lock: HeldLockSpec, requests: Request[]) {
  // PGlite 只有一个连接，仅验证相同命令序列的结果。
  if (testDbMode() === 'pglite') {
    const statuses = [];
    for (const run of requests) statuses.push((await run()).status);
    return statuses;
  }
  const results = await queueBehind(lock, database, requests);
  return results.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return (result.value as Response).status;
  });
}

it('AC-PRM-F657 撤销按版本执行，同键只记一次审计，失去管理员能力后可重新任命', async () => {
  const w = await setup();
  expect((await w.revoke(w.id, w.asAdmin, 9)).status).toBe(409);
  const run = () => w.revoke(w.id, w.asAdmin, 1, 'revoke-1');
  for (const result of [await run(), await run()]) {
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ id: w.id, status: 'revoked', revision: 2 });
  }
  expect((await w.api.request('GET', path, w.second)).status).toBe(403);
  const events = await withTenant(w.db, w.tenant.id, (tx) =>
    tx.select().from(auditEvents).where(eq(auditEvents.objectId, w.id)),
  );
  expect(events.map((event) => event.action).sort()).toEqual(['permission_admin.create', 'permission_admin.revoke']);
  const reappoint = () => w.appoint(w.asAdmin, w.second.user, 'appoint-2');
  expect((await reappoint()).status).toBe(201);
  expect((await run()).status).toBe(200);
  const rows = (await w.rows()).filter((row) => row.userId === w.second.user);
  expect(rows.map((row) => row.status).sort()).toEqual(['active', 'revoked']);
  const reduced = await w.api.request('PUT', `${path}/${w.adminRecord.id}`, {
    ...w.asAdmin,
    ifMatch: w.adminRecord.revision,
    body: { grantableAdminRoles: [], grantableProfileIds: [] },
  });
  expect(reduced.status).toBe(200);
  expect((await run()).status).toBe(403);
  expect((await reappoint()).status).toBe(403);
});

it('AC-PRM-F657 无菜单或超出可授权身份都拒绝，最后一名租户管理员不能撤销', async () => {
  const w = await setup();
  const member = await addMember(w, 'ordinary');
  expect((await w.revoke(w.id, { ...w.asAdmin, user: member.id })).status).toBe(403);
  const list = await w.api.request('GET', path, w.second);
  expect(await list.json()).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ id: w.adminRecord.id, canRevoke: false })]),
  });
  expect((await w.revoke(w.adminRecord.id, w.second)).status).toBe(403);
  expect((await w.revoke(w.adminRecord.id)).status).toBe(409);
});

it('AC-PRM-F657 两名租户管理员同时自撤仍保留一名', async () => {
  const w = await setup('tenant_admin');
  expect(
    await w.behindRevoke(
      () => w.revoke(w.adminRecord.id),
      () => w.revoke(w.id, w.second),
    ),
  ).toEqual([200, 409]);
  expect((await w.rows()).filter((r) => r.status === 'active')).toHaveLength(1);
});

it('AC-PRM-F657 并发撤销与两次任命至多生成一条有效记录', async () => {
  const w = await setup();
  const [revoked, ...created] = await w.behindRevoke(w.revoke, w.appoint, w.appoint);
  expect(revoked).toBe(200);
  expect(created.sort()).toEqual([201, 409]);
  const rows = (await w.rows()).filter((r) => r.userId === w.second.user);
  expect(rows.filter((r) => r.status === 'active')).toHaveLength(1);
  expect(rows.find((r) => r.id === w.id)?.status).toBe('revoked');
});

it('AC-PRM-F657 撤销后排队的自我任命不得恢复权限', async () => {
  const w = await setup();
  const statuses = await w.behindRevoke(w.revoke, () => w.appoint(w.second));
  const active = (await w.rows()).filter((r) => r.userId === w.second.user && r.status === 'active');
  expect({ statuses, count: active.length }).toEqual({ statuses: [200, 403], count: 0 });
});

it.runIf(testDbMode() === 'pg').each(['移出', '停用'])(
  'AC-PRM-F657 等锁期间操作者被%s，首次与重放均拒绝',
  async (kind) => {
    const w = await setup();
    const target = await addMember(w, 'third');
    const create = async () => {
      const res = await w.appoint(w.asAdmin, target.id);
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };
    const old = await create();
    const replay = () => w.revoke(old, w.second, 1, 'replay');
    expect((await replay()).status).toBe(200);
    const fresh = await create();
    const lock: HeldLockSpec = {
      run: (fn) => (kind === '移出' ? withTenant(w.db, w.tenant.id, fn) : withPlatform(w.db, fn)),
      take: (tx) => advisoryLock(tx, 'permission.admin.revoke:', asUuid(w.tenant.id)),
      async afterRelease(tx) {
        if (kind === '移出')
          await tx
            .update(tenantMemberships)
            .set({ status: 'revoked' })
            .where(eq(tenantMemberships.userId, w.second.user));
        else await tx.update(users).set({ status: 'disabled' }).where(eq(users.id, w.second.user));
      },
    };
    expect(await queued(w.db, lock, [() => w.revoke(fresh, w.second), replay])).toEqual([403, 403]);
    expect((await w.rows()).find((row) => row.id === fresh)?.status).toBe('active');
  },
);

it('AC-PRM-F657 写入声明登记事务守卫', async () => {
  const w = await setup();
  const routes = routeManifest(w.api.app).declared.filter((r) => r.method === 'POST' || r.method === 'PUT');
  const footprint = (url: string, method = 'POST') =>
    routes.find((r) => r.method === method && r.path === url)?.policy.write?.footprint;
  expect(footprint(`${path}/:id`, 'PUT')).toBe('permission.updateGuard');
  expect(footprint(`${path}/:id/revoke`)).toBe('permission.revokeGuard');
  expect(footprint(path)).toBe('permission.createAdminGuard');
});
