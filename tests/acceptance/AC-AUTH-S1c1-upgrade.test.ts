/** B-01 S1c-1a 升级（DEC-913，设计 §3.8、S1-16）：旧结构库（仅到 S1b-2）上造会话后升级；五个入口对 PUBLIC 无执行权，app_user 只能调租户准入。 */
import { sql, withPlatform, withTenant } from '@italent/db';
import { pgErrorCode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { member, newTenant, newUser, rowsOf } from './support/auth-s1a.js';
import { hashOf, plantSession } from './support/auth-session.js';

const database = useTestDb({ migrateBefore: '_b01_s1c1a_session' });
const NAMES = ['auth_admit_platform', 'auth_admit_tenant', 'auth_logout', 'auth_resolve_session', 'auth_touch_session'];
const NOW = sql`'2026-01-01T08:30:00Z'::timestamptz`;

it('S1c-1a 升级：五个入口按角色授权；升级前的会话可解析、可准入、可登出', async () => {
  const { db } = database();
  const [user, tenant, stranger] = [await newUser(db), await newTenant(db), await newTenant(db)];
  await member(db, tenant.id, user.id);
  const planted = await plantSession(db, user.id);
  const grants = async () =>
    rowsOf<{ name: string; platform: boolean; tenant: boolean; public: boolean }>(
      await db.execute(sql`SELECT p.proname AS name,
        has_function_privilege('app_platform', p.oid, 'EXECUTE') AS platform,
        has_function_privilege('app_user', p.oid, 'EXECUTE') AS tenant,
        EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public
        FROM pg_proc p WHERE p.proname::text = ANY(string_to_array(${NAMES.join(',')}, ',')) ORDER BY p.proname`),
    );
  expect(await grants()).toEqual([]);
  await database().migrate();
  expect(await grants()).toEqual(
    NAMES.map((name) => ({
      name,
      platform: name !== 'auth_admit_tenant',
      tenant: name === 'auth_admit_tenant',
      public: false,
    })),
  );

  const platformCall = <T>(query: ReturnType<typeof sql>) =>
    withPlatform(db, async (tx) => rowsOf<T>(await tx.execute(query)));
  const tenantCall = <T>(tenantId: string, query: ReturnType<typeof sql>) =>
    withTenant(db, tenantId, async (tx) => rowsOf<T>(await tx.execute(query)));
  const hash = sql`decode(${hashOf(planted.token)}, 'hex')`;
  const [ref] = await platformCall<{ user_id: string; session_id: string; credential_epoch: string }>(
    sql`SELECT user_id::text, session_id::text, credential_epoch::text FROM auth_resolve_session(${hash})`,
  );
  expect(ref).toEqual({ user_id: user.id, session_id: planted.id, credential_epoch: '0' });
  const admit = (tenantId: string) =>
    tenantCall<Record<string, unknown>>(
      tenantId,
      sql`SELECT * FROM auth_admit_tenant(${planted.id}::uuid, 0::bigint, ${NOW})`,
    );
  expect(await admit(tenant.id)).toEqual([{ outcome: 'ok', tenant_name: tenant.name, timezone: tenant.timezone }]);
  // 受限准入只回本请求需要的结果：非成员租户只得到 not_member，不带名称与时区
  expect(await admit(stranger.id)).toEqual([{ outcome: 'not_member', tenant_name: null, timezone: null }]);

  const denied = (call: Promise<unknown>) => call.then(() => 'ok', pgErrorCode);
  expect(await denied(tenantCall(tenant.id, sql`SELECT auth_logout(${hash}, ${NOW})`))).toBe('42501');
  expect(await denied(tenantCall(tenant.id, sql`SELECT * FROM auth_resolve_session(${hash})`))).toBe('42501');
  expect(await denied(platformCall(sql`SELECT * FROM auth_admit_tenant(${planted.id}::uuid, 0::bigint, ${NOW})`))).toBe(
    '42501',
  );

  await platformCall(sql`SELECT auth_logout(${hash}, ${NOW})`);
  const [after] = rowsOf<{ reason: string; events: number }>(
    await db.execute(sql`SELECT s.revoke_reason AS reason, (SELECT count(*)::int FROM auth_security_events e
      WHERE e.session_id = s.id AND e.kind = 'logout') AS events
      FROM auth_sessions s WHERE s.id = ${planted.id}::uuid`),
  );
  expect(after).toEqual({ reason: 'logout', events: 1 });
});
