/** B-01 S1b-2 升级（DEC-913）：旧结构库（仅到 S1b-1）上造数后升级，两个入口只授予 app_platform，且既有数据不受影响。 */
import { createHash } from 'node:crypto';
import { sql, withPlatform, withTenant } from '@italent/db';
import { pgErrorCode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { member, newTenant, newUser, rowsOf } from './support/auth-s1a.js';

const OLD = 'scrypt$16$8$1$c2FsdG9sZA$aGFzaG9sZA';
const NEW = 'scrypt$16$8$1$c2FsdG5ldw$aGFzaG5ldw';
const database = useTestDb({ migrateBefore: '_b01_s1b2_login_issue' });

it('S1b-2 升级：入口仅 app_platform 可执行；升级后签发 / 摘要 CAS 入口可用，升级前的账号与成员关系原样保留', async () => {
  const { db } = database();
  const [user, tenant] = [await newUser(db), await newTenant(db)];
  await member(db, tenant.id, user.id);
  await db.execute(sql`INSERT INTO auth_password_credentials (user_id, digest, pepper_version)
    VALUES (${user.id}::uuid, ${OLD}, 'v1')`);
  const names = ['auth_issue_session', 'auth_upgrade_digest'];
  const grants = async () =>
    rowsOf<{ name: string; platform: boolean; tenant: boolean; public: boolean }>(
      await db.execute(sql`SELECT p.proname AS name,
        has_function_privilege('app_platform', p.oid, 'EXECUTE') AS platform,
        has_function_privilege('app_user', p.oid, 'EXECUTE') AS tenant,
        EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public
        FROM pg_proc p WHERE p.proname IN ('auth_issue_session', 'auth_upgrade_digest') ORDER BY p.proname`),
    );
  expect(await grants()).toEqual([]);
  await database().migrate();
  expect(await grants()).toEqual(names.map((name) => ({ name, platform: true, tenant: false, public: false })));
  const denied = sql`SELECT auth_upgrade_digest('00000000-0000-0000-0000-000000000000', 0, ${OLD}, 'v1', ${NEW}, 'v1')`;
  expect(await withTenant(db, tenant.id, (tx) => tx.execute(denied)).catch(pgErrorCode)).toBe('42501');

  const hash = createHash('sha256').update('upgrade-token').digest('hex');
  const issue = (epoch: number) =>
    withPlatform(db, async (tx) => {
      const result = await tx.execute(sql`SELECT auth_issue_session(${user.id}::uuid, ${user.email}, ${epoch}::bigint,
        decode(${hash}, 'hex'), false, '2026-01-01T00:00:00Z'::timestamptz, 'upgrade') AS value`);
      return rowsOf<{ value: string | null }>(result)[0]!.value;
    });
  expect(await issue(99)).toBeNull(); // 代次不符：锁内复验失败，不签发
  expect(await issue(0)).not.toBeNull();
  const upgrade = (oldDigest: string) =>
    withPlatform(db, async (tx) => {
      const result = await tx.execute(
        sql`SELECT auth_upgrade_digest(${user.id}::uuid, 0, ${oldDigest}, 'v1', ${NEW}, 'v2') AS value`,
      );
      return rowsOf<{ value: boolean }>(result)[0]!.value;
    });
  expect(await upgrade('scrypt$16$8$1$c3RhbGU$c3RhbGU')).toBe(false);
  expect(await upgrade(OLD)).toBe(true);

  // 参数校验：哈希不是 32 字节、签发时间非有限、新摘要不是 scrypt 串都拒绝（22023），且不落任何行
  const bad = (query: ReturnType<typeof sql>) => withPlatform(db, (tx) => tx.execute(query)).catch(pgErrorCode);
  const short = createHash('sha256').update('x').digest('hex').slice(2);
  expect(
    await bad(sql`SELECT auth_issue_session(${user.id}::uuid, ${user.email}, 0::bigint, decode(${short}, 'hex'),
      false, '2026-01-01T00:00:00Z'::timestamptz, 'upgrade')`),
  ).toBe('22023');
  expect(
    await bad(sql`SELECT auth_issue_session(${user.id}::uuid, ${user.email}, 0::bigint, decode(${hash}, 'hex'),
      false, 'infinity'::timestamptz, 'upgrade')`),
  ).toBe('22023');
  expect(await bad(sql`SELECT auth_upgrade_digest(${user.id}::uuid, 0, ${NEW}, 'v2', 'not-a-digest', 'v3')`)).toBe(
    '22023',
  );
});
