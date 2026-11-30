import { randomUUID } from 'node:crypto';
import { and, eq, grantMembership, permissionAdmins, withTenant, type Db } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { provisionTenant } from '../../apps/api/src/modules/platform/provisioning.js';
import { BASE as PERMISSION } from './AC-PRM-support.js';
import { failWith500, resultPath, withLedgerFault } from './support/f537-rollback.js';
import { newUser, seedOperator } from './support/platform-api.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const now = new Date('2026-11-30T08:00:00Z');
const base = '/api/tenant/onboarding';

async function fixture(db: Db) {
  const platform = await seedOperator(db, `ZZ_F600_OPS_${uniqueSuffix()}`);
  const admin = await newUser(db, `ZZ_F600_ADMIN_${uniqueSuffix()}`);
  const actor = await newUser(db, `ZZ_F600_ACTOR_${uniqueSuffix()}`);
  const { tenant } = await provisionTenant(
    db,
    {
      code: `ZZ_F600_${uniqueSuffix()}`,
      name: 'ZZ_F600 入职配置',
      firstAdminUserId: admin.id,
      exceptionAdminUserId: admin.id,
    },
    cmd(platform.id),
    now,
  );
  const api = tenantApi(db, { authorize: undefined, clock: () => now });
  const asAdmin = { tenant: tenant.id, user: admin.id };
  const asActor = { tenant: tenant.id, user: actor.id };
  await grantMembership(db, { tenantId: tenant.id, userId: actor.id, expectedRevision: 0 }, cmd(platform.id));
  const granted = await api.request('POST', `${PERMISSION}/admins`, {
    ...asAdmin,
    body: { userId: actor.id, role: 'tenant_admin', grantableAdminRoles: [], grantableProfileIds: [] },
  });
  expect(granted.status, await granted.text()).toBe(201);

  return {
    api,
    asAdmin,
    asActor,
    async revokeSettingsPermission() {
      const revoked = await withTenant(db, tenant.id, (tx) =>
        tx
          .update(permissionAdmins)
          .set({ status: 'revoked' })
          .where(and(eq(permissionAdmins.tenantId, tenant.id), eq(permissionAdmins.userId, actor.id)))
          .returning({ status: permissionAdmins.status }),
      );
      expect(revoked).toEqual([{ status: 'revoked' }]);
    },
  };
}

describe('AC-CMD-F600 欢迎信与入职手册的作废回执', () => {
  const resources = [
    {
      label: '欢迎信',
      path: `${base}/welcome-letters`,
      create: { name: 'ZZ_F600 欢迎信', title: '欢迎', body: '{{employeeName}}你好。' },
    },
    {
      label: '入职手册',
      path: `${base}/handbooks`,
      create: { name: 'ZZ_F600 入职手册', title: '入职手册', blocks: [{ type: 'heading', text: '第一天' }] },
    },
  ];

  it.each(resources.flatMap((resource) => ['POST', 'PATCH', 'DELETE'].map((method) => ({ ...resource, method }))))(
    '$label $method：有权时可回查已回滚，撤权后原键与不存在键均为同正文 404',
    async ({ path, method, create }) => {
      const { db } = database();
      const { api, asAdmin, asActor, revokeSettingsPermission } = await fixture(db);
      let target = path;
      let ifMatch = 0;
      if (method !== 'POST') {
        const created = await api.request('POST', path, { ...asAdmin, ifMatch: 0, body: create });
        expect(created.status, await created.clone().text()).toBe(201);
        const { id, revision } = (await created.json()) as { id: string; revision: number };
        target = `${path}/${id}`;
        ifMatch = revision;
      }
      const body = method === 'POST' ? create : method === 'PATCH' ? { name: 'ZZ_F600 改名' } : undefined;
      const key = randomUUID();
      const faulty = tenantApi(withLedgerFault(db, failWith500), { authorize: undefined, clock: () => now });
      const failed = await faulty.request(method, target, { ...asActor, ifMatch, body, idempotencyKey: key });
      expect(failed.status, await failed.text()).toBe(500);

      const visible = await api.request('GET', resultPath(key), asActor);
      expect(visible.status, await visible.clone().text()).toBe(200);
      expect(await visible.json()).toMatchObject({
        status: 'not_executed',
        commandId: key,
        commandType: `${method} ${path}${method === 'POST' ? '' : '/:id'}`,
        httpStatus: 500,
        completedAt: expect.any(String),
      });

      await revokeSettingsPermission();
      const denied = await api.request(method, target, { ...asActor, ifMatch, body });
      expect(denied.status, await denied.text()).toBe(403);
      const missing = await api.request('GET', resultPath(randomUUID()), asActor);
      expect(missing.status).toBe(404);
      const hidden = await api.request('GET', resultPath(key), asActor);
      expect(hidden.status).toBe(404);
      expect(await hidden.text()).toBe(await missing.text());
    },
  );
});
