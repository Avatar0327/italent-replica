/**
 * B-01 S1a-1 升级（DEC-913）：在旧结构库上造数后升级。本片只建表，不回填、不建触发器：
 * 升级后六张表为空，升级后新增账号也不会自动出现状态行（初始化与资格触发器同迁移启用，属 S1a-2）。
 */
import { createUser, sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb({ migrateBefore: '_b01_s1a1_auth_tables' });
const rowsOf = <T>(v: unknown): T[] => (Array.isArray(v) ? v : (v as { rows: T[] }).rows) as T[];
const tablesPresent = async () =>
  rowsOf<{ n: number }>(
    await database().db.execute(sql`SELECT count(*)::int AS n FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname LIKE 'auth\_%'`),
  )[0]?.n;

it('AC-AUTH-S1a1-09：旧库已有账号，升级后只多出六张空表，不回填、不触发', async () => {
  const { db } = database();
  const before = await createUser(
    db,
    { email: `s1a1-${uniqueSuffix()}@example.com`, displayName: '升级前账号' },
    cmd(),
  );
  expect(await tablesPresent()).toBe(0); // 夹具确实建在旧结构上

  await database().migrate();

  expect(await tablesPresent()).toBe(6);
  const counts = rowsOf<{ t: string; n: number }>(
    await db.execute(sql`SELECT 'state' AS t, count(*)::int AS n FROM auth_account_state
      UNION ALL SELECT 'credentials', count(*)::int FROM auth_password_credentials
      UNION ALL SELECT 'sessions', count(*)::int FROM auth_sessions
      UNION ALL SELECT 'events', count(*)::int FROM auth_security_events`),
  );
  expect(counts.filter((r) => r.n !== 0)).toEqual([]);
  const after = await createUser(db, { email: `s1a1-${uniqueSuffix()}@example.com`, displayName: '升级后账号' }, cmd());
  const states = rowsOf<{ n: number }>(
    await db.execute(sql`SELECT count(*)::int AS n FROM auth_account_state WHERE user_id IN
      (${before.id}::uuid, ${after.id}::uuid)`),
  );
  expect(states[0]?.n).toBe(0);
});
