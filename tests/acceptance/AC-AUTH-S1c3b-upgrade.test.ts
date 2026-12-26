import { sql, withPlatform } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { insertSession, makeOperator, newUser, rowsOf } from './support/auth-s1a.js';

const database = useTestDb({ migrateBefore: '_b01_s1c3b_platform_write' });

it('B11 升级前的会话可持锁复核，仅 app_platform 可执行', async () => {
  const { db } = database();
  const { id } = await newUser(db);
  await makeOperator(db, id);
  const session = await insertSession(db, id);
  const acl = async () =>
    rowsOf(
      await db.execute(sql`SELECT prosecdef, proconfig,
    has_function_privilege('public',oid,'EXECUTE') AS pub,
    has_function_privilege('app_user',oid,'EXECUTE') AS tenant,
    has_function_privilege('app_platform',oid,'EXECUTE') AS platform
    FROM pg_proc WHERE proname='auth_hold_platform'`),
    );
  expect(await acl()).toEqual([]);
  await database().migrate();
  expect(await acl()).toEqual([
    {
      prosecdef: true,
      proconfig: ['search_path=public, pg_temp'],
      pub: false,
      tenant: false,
      platform: true,
    },
  ]);
  const result = await withPlatform(db, (tx) =>
    tx.execute(sql`SELECT outcome FROM auth_hold_platform(
    ${session},0,NULL,ARRAY[${id}::uuid,${id}::uuid])`),
  );
  expect(rowsOf(result)).toEqual([{ outcome: 'ok' }]);
});
