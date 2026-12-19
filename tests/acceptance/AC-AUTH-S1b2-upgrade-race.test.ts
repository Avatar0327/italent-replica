/** B-01 S1b-2（S1-17）：真 PG 交错——两个正确登录同验旧摘要，先提交者升级，后提交者 CAS 未命中仍签发。 */
import { sql } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { rowsOf } from './support/auth-s1a.js';
import { appFor, LIGHT, login, PASSWORD, PEPPERS, seedAccount } from './support/auth-login.js';

const testDb = useTestDb();

describe.skipIf(testDbMode() !== 'pg')('AC-AUTH-S1b2-05（S1-17）真 PostgreSQL 交错', () => {
  it('两个登录都验证同一旧摘要后才继续；一个升级成功，另一个 CAS 未命中仍签发；两会话有效，无失败计数与锁定事件', async () => {
    const { db } = testDb();
    const peppers = { keys: new Map([...PEPPERS.keys, ['v2', Buffer.alloc(32, 8)]]), current: 'v2' };
    let held = 0;
    let release!: () => void;
    let reached!: () => void;
    const barrier = new Promise<void>((resolve) => (release = resolve));
    const both = new Promise<void>((resolve) => (reached = resolve));
    const { app } = appFor(db, {
      peppers,
      accepted: [LIGHT],
      concurrency: 10,
      afterVerify: async () => {
        held += 1;
        if (held === 2) reached();
        await barrier;
      },
    });
    const user = await seedAccount(db, { pepper: 'v1' });
    const before = rowsOf<{ digest: string }>(
      await db.execute(sql`SELECT digest FROM auth_password_credentials WHERE user_id = ${user.id}::uuid`),
    )[0]!.digest;
    const pair = [1, 2].map(() => login(app, { login: user.login, password: PASSWORD, rememberMe: false }));
    await both; // 两个都已验证旧摘要、尚未进入 T2
    release();
    expect((await Promise.all(pair)).map((r) => r.status)).toEqual([200, 200]);
    const [after] = rowsOf<{ digest: string; pepper_version: string }>(
      await db.execute(
        sql`SELECT digest, pepper_version FROM auth_password_credentials WHERE user_id = ${user.id}::uuid`,
      ),
    );
    expect(after).toMatchObject({ pepper_version: 'v2' });
    expect(after!.digest).not.toBe(before);
    const live = rowsOf<{ n: number }>(
      await db.execute(
        sql`SELECT count(*)::int AS n FROM auth_sessions WHERE user_id = ${user.id}::uuid AND revoked_at IS NULL`,
      ),
    );
    expect(live[0]!.n).toBe(2);
    const counters = rowsOf<{ failures: number }>(
      await db.execute(sql`SELECT coalesce(sum(confirmed_failures), 0)::int AS failures FROM auth_login_throttles`),
    );
    expect(counters[0]!.failures).toBe(0);
    const locked = rowsOf<{ n: number }>(
      await db.execute(sql`SELECT count(*)::int AS n FROM auth_security_events WHERE kind = 'locked'`),
    );
    expect(locked[0]!.n).toBe(0);
  });
});
