import { auditEvents, eq, permissionAdmins, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { addMember, BASE, seedPermissionWorld } from './AC-PRM-support.js';

const db = useTestDb();
const path = `${BASE}/admins`;

async function setup(role = 'system_admin') {
  const w = await seedPermissionWorld(db().db);
  const { id: userId } = await addMember(w, 'second');
  const body = { userId, role, grantableAdminRoles: [role], grantableProfileIds: [] };
  const appoint = () => w.api.request('POST', path, { ...w.asAdmin, body });
  const created = await appoint();
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const second = { ...w.asAdmin, user: userId };
  const revoke = (target = id, as = w.asAdmin, ifMatch = 1, idempotencyKey?: string) =>
    w.api.request('POST', `${path}/${target}/revoke`, { ...as, ifMatch, idempotencyKey });
  const rows = () => withTenant(w.db, w.tenant.id, (tx) => tx.select().from(permissionAdmins));
  return { ...w, second, id, appoint, revoke, rows };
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
  expect((await w.appoint()).status).toBe(201);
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
  const results = await Promise.all([w.revoke(w.adminRecord.id), w.revoke(w.id, w.second)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await w.rows()).filter((r) => r.status === 'active')).toHaveLength(1);
});

it('AC-PRM-F657 并发撤销与两次任命至多生成一条有效记录', async () => {
  const w = await setup();
  const [revoked, ...created] = await Promise.all([w.revoke(), w.appoint(), w.appoint()]);
  expect(revoked.status).toBe(200);
  for (const res of created) expect([201, 409]).toContain(res.status);
  if (created.every((r) => r.status === 409)) expect((await w.appoint()).status).toBe(201);
  const rows = (await w.rows()).filter((r) => r.userId === w.second.user);
  expect(rows.filter((r) => r.status === 'active')).toHaveLength(1);
  expect(rows.find((r) => r.id === w.id)?.status).toBe('revoked');
});
