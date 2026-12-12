import { sql, withPlatform, withTenant } from '@italent/db';
import { pgErrorCode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { createLoginThrottle } from '../../apps/api/src/modules/auth/login-throttle.js';
import { newTenant, newUser, rowsOf } from './support/auth-s1a.js';

const database = useTestDb({ migrateBefore: '_b01_s1b1_login_throttle' });

it('S1b-1 升级：平台仅能调用受限入口，租户与 PUBLIC 无执行授权', async () => {
  const { db } = database();
  const user = await newUser(db);
  const tenant = await newTenant(db);
  const routines = async () =>
    rowsOf<{ name: string; platform: boolean; tenant: boolean; public: boolean }>(
      await db.execute(sql`SELECT p.proname AS name,
      has_function_privilege('app_platform', p.oid, 'EXECUTE') AS platform,
      has_function_privilege('app_user', p.oid, 'EXECUTE') AS tenant,
      EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public
      FROM pg_proc p WHERE p.proname IN (
        'auth_reserve_login', 'auth_settle_login', 'auth_release_login', 'auth_reclaim_login'
      )
      ORDER BY p.proname`),
    );
  expect(await routines()).toEqual([]);
  await database().migrate();
  expect(await routines()).toEqual(
    ['reclaim', 'release', 'reserve', 'settle'].map((action) => ({
      name: `auth_${action}_login`,
      platform: true,
      tenant: false,
      public: false,
    })),
  );
  const call = sql`SELECT auth_release_login('00000000-0000-0000-0000-000000000000')`;
  expect(await withTenant(db, tenant.id, (tx) => tx.execute(call)).catch(pgErrorCode)).toBe('42501');
  expect(await withPlatform(db, (tx) => tx.execute(sql`SELECT 1 FROM auth_attempt_leases`)).catch(pgErrorCode)).toBe(
    '42501',
  );
  const throttle = createLoginThrottle(db, { key: Buffer.alloc(32, 42), requestTimeoutMs: 30_000 });
  expect(
    await throttle.run({ loginName: user.email!, ipBucket: 'upgrade-fixture' }, async ({ snapshot, settle }) => {
      expect(snapshot.userId).toBe(user.id);
      return withPlatform(db, (tx) => settle(tx, 'success'));
    }),
  ).toBe(true);
});
