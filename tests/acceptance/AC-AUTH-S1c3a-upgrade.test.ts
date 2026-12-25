import { getUser, sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { insertSession, member, newTenant, newUser, rowsOf } from './support/auth-s1a.js';

const database = useTestDb({ migrateBefore: '_b01_s1c3a_tenant_write' });

it('A9 已有邮箱与会话升级，保留旧账户，复核入口只有 app_user 可调用', async () => {
  const { db } = database();
  const { id: tenantId } = await newTenant(db);
  const user = await newUser(db);
  await member(db, tenantId, user.id);
  const sessionId = await insertSession(db, user.id);
  const acl = async () =>
    rowsOf(
      await db.execute(sql`SELECT proacl::text AS acl,prosecdef,proconfig
    FROM pg_proc WHERE proname='tenant_provision_account'`),
    );
  const before = await acl();
  await database().migrate();
  expect(await acl()).toEqual(before);
  expect(await getUser(db, user.id)).toEqual(user);
  const grants = await db.execute(sql`SELECT has_function_privilege('public',oid,'EXECUTE') AS pub,
    has_function_privilege('app_user',oid,'EXECUTE') AS tenant,
    has_function_privilege('app_platform',oid,'EXECUTE') AS platform
    FROM pg_proc WHERE proname='auth_hold_tenant'`);
  expect(rowsOf(grants)).toEqual([{ pub: false, tenant: true, platform: false }]);
  const result = await withTenant(db, tenantId, (tx) =>
    tx.execute(sql`SELECT outcome FROM auth_hold_tenant(${sessionId},0,NULL)`),
  );
  expect(rowsOf(result)).toEqual([{ outcome: 'ok' }]);
});

it('A9 预锁仅为内部触发器，不能直接调用', async () => {
  const { db } = database();
  const grants = await db.execute(sql`SELECT p.prosecdef AS definer,p.proconfig AS config,
      has_function_privilege('public',p.oid,'EXECUTE') AS pub,
      has_function_privilege('app_user',p.oid,'EXECUTE') AS tenant,
      has_function_privilege('app_platform',p.oid,'EXECUTE') AS platform
      FROM pg_proc p JOIN pg_trigger t ON t.tgfoid=p.oid
      WHERE p.proname='tenant_prelock_membership_insert' AND t.tgrelid='tenant_memberships'::regclass
        AND t.tgenabled='O' AND t.tgtype=7`);
  expect(rowsOf(grants)).toEqual([
    { definer: true, config: ['search_path=public, pg_temp'], pub: false, tenant: false, platform: false },
  ]);
});
