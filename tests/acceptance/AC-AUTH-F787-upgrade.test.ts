import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { member, newTenant, newUser, rowsOf } from './support/auth-s1a.js';
import { plantSession } from './support/auth-session.js';
import { migrateThrough } from './support/auth-upgrade.js';

const database = useTestDb({ migrateBefore: '_f787_member_lock' });

it('DEC-1527 U3 升级只改变成员行锁，保留属主、配置和执行权限', async () => {
  const { db, migrate } = database();
  const { id } = await newTenant(db);
  const user = await newUser(db);
  await member(db, id, user.id);
  const now = new Date('2026-10-06T01:00:00Z');
  const session = await plantSession(db, user.id, { createdAt: now.getTime() });
  const definition = async () =>
    rowsOf<{ body: string }>(
      await db.execute(sql`
    SELECT pg_get_functiondef(oid) AS body, proowner, prosecdef, proconfig, proacl::text,
      has_function_privilege('public',oid,'EXECUTE') AS pub,
      has_function_privilege('app_platform',oid,'EXECUTE') AS platform,
      has_function_privilege('app_user',oid,'EXECUTE') AS tenant
    FROM pg_proc WHERE oid='auth_hold_tenant(uuid,bigint,timestamptz,uuid,text)'::regprocedure`),
    )[0]!;
  const before = await definition();
  const old = "AND (p_email IS NOT NULL OR status = 'revoked') FOR UPDATE;";
  expect(before.body.split(old)).toHaveLength(2);
  await migrateThrough(migrate, '_f787_member_lock');
  const after = await definition();
  expect(after).toEqual({ ...before, body: before.body.replace(old, old.replace('FOR UPDATE', 'FOR NO KEY UPDATE')) });
  expect(after).toMatchObject({
    prosecdef: true,
    proconfig: ['search_path=public, pg_temp'],
    pub: false,
    platform: false,
    tenant: true,
  });
  const result = await withTenant(db, id, (tx) =>
    tx.execute(sql`SELECT current_user,outcome FROM auth_hold_tenant(
    ${session.id},0,${now.toISOString()}::timestamptz)`),
  );
  expect(rowsOf(result)).toEqual([{ current_user: 'app_user', outcome: 'ok' }]);
});
