/**
 * B-01 S1a-1 升级（DEC-913）：在旧结构库上造数后升级，六张表齐全。
 * S1a-2 起，初始化回填与资格触发器在后续迁移里启用：账号状态行由回填 / 触发器产生，
 * 其余五张表（凭据、会话、限流、预留、安全事件）仍然为空。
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

it('AC-AUTH-S1a1-09：旧库已有账号，升级后多出六张表；除账号状态行（S1a-2 回填）外都是空的', async () => {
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
    await db.execute(sql`SELECT 'credentials' AS t, count(*)::int AS n FROM auth_password_credentials
      UNION ALL SELECT 'sessions', count(*)::int FROM auth_sessions
      UNION ALL SELECT 'events', count(*)::int FROM auth_security_events`),
  );
  expect(counts.filter((r) => r.n !== 0)).toEqual([]);
  const after = await createUser(db, { email: `s1a1-${uniqueSuffix()}@example.com`, displayName: '升级后账号' }, cmd());
  const states = rowsOf<{ n: number }>(
    await db.execute(sql`SELECT count(*)::int AS n FROM auth_account_state WHERE user_id IN
      (${before.id}::uuid, ${after.id}::uuid)`),
  );
  expect(states[0]?.n).toBe(2); // 升级前账号由回填产生，升级后账号由触发器产生
});
