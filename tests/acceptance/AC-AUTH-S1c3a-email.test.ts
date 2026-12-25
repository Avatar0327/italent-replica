/** DEC-1471：真实迁移后的邮箱兼容性和角色边界。 */
import './support/exit-gate-enforced.js';
import { getUser, sql, withPlatform, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { changeRehireLoginEmail } from '../../apps/api/src/modules/permission/user-provisioning.js';
import { downstreamWorld } from './AC-EXIT-downstream-support.js';
import { newTenant, rowsOf } from './support/auth-s1a.js';
import { seedOperator } from './support/platform-api.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

it('A11 登录邮箱使用同名部分唯一索引，保留小写检查，开户函数仅授权租户', async () => {
  const { db } = database();
  const index = await db.execute(sql`SELECT i.indisunique AS uniq, pg_get_expr(i.indpred,i.indrelid) AS predicate,
    EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=i.indrelid AND conname='users_email_lowercase') AS lower_case
    FROM pg_index i WHERE i.indexrelid='users_email_unique'::regclass AND i.indrelid='users'::regclass`);
  expect(rowsOf(index)).toEqual([{ uniq: true, predicate: '(email IS NOT NULL)', lower_case: true }]);
  const grants = await db.execute(sql`SELECT p.prosecdef AS definer, p.proconfig AS config,
    has_function_privilege('app_platform',p.oid,'EXECUTE') AS platform,
    has_function_privilege('app_user',p.oid,'EXECUTE') AS tenant,
    has_function_privilege('public',p.oid,'EXECUTE') AS pub FROM pg_proc p
    WHERE p.oid = 'tenant_provision_account(text,text,uuid,text)'::regprocedure`);
  expect(rowsOf(grants)).toEqual([
    { definer: true, config: ['search_path=public, pg_temp'], platform: false, tenant: true, pub: false },
  ]);
});

it('A11 受限开户能创建和复用，空邮箱账号可并存，平台重复创建返回 409 EMAIL_TAKEN', async () => {
  const { db } = database();
  const { id } = await newTenant(db);
  const operator = await seedOperator(db);
  const email = `create-${uniqueSuffix()}@example.com`;
  const provision = (login: string) =>
    withTenant(
      db,
      id,
      async (tx) =>
        rowsOf<{ account_id: string; created: boolean }>(
          await tx.execute(sql`SELECT * FROM tenant_provision_account(
      ${login}, '合成账号', ${operator.id}::uuid, ${cmd().commandId})`),
        )[0]!,
    );
  const first = await provision(email);
  expect(first.created).toBe(true);
  expect(await provision(email.toUpperCase())).toEqual({ account_id: first.account_id, created: false });
  expect((await getUser(db, first.account_id))?.email).toBe(email);
  const empty = await withPlatform(db, (tx) =>
    tx.execute(sql`INSERT INTO users(email,display_name)
    VALUES(NULL,'未分配甲'),(NULL,'未分配乙') RETURNING id`),
  );
  expect(new Set(rowsOf<{ id: string }>(empty).map((row) => row.id)).size).toBe(2);
  const res = await tenantApi(db).request('POST', '/api/platform/users', {
    user: operator.id,
    body: { email, displayName: '重复开户' },
  });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ error: { code: 'CONFLICT', details: { reason: 'EMAIL_TAKEN' } } });
});

it('A11 重聘重复邮箱返回 409 EMAIL_TAKEN，原登录名保持不变', async () => {
  const { db } = database();
  const now = new Date('2026-10-06T01:00:00Z');
  const world = await downstreamWorld(db, uniqueSuffix(), now.toISOString().slice(0, 10));
  const tenantId = world.session.tenant.id;
  const target = await world.applicantAccount(world.employee.id);
  const before = await getUser(db, target);
  const actor = world.session.user;
  const write = { tenantId, userId: actor.id, now, commandId: cmd().commandId };
  await expect(
    withTenant(db, tenantId, (tx) => changeRehireLoginEmail(tx, write, target, actor.email!)),
  ).rejects.toMatchObject({ status: 409, code: 'CONFLICT', details: { reason: 'EMAIL_TAKEN' } });
  expect(await getUser(db, target)).toEqual(before);
});
