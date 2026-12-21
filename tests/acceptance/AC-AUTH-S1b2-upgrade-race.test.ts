/** B-01 S1b-2（S1-17）：真 PG 交错——两个正确登录同验旧摘要，先提交者升级，后提交者 CAS 未命中仍签发。 */
import { sql } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { rowsOf } from './support/auth-s1a.js';
import { appFor, LIGHT, login, PASSWORD, PEPPERS, seedAccount, sha256, tokenOf } from './support/auth-login.js';

const testDb = useTestDb();

describe.skipIf(testDbMode() !== 'pg')('AC-AUTH-S1b2-05（S1-17）真 PostgreSQL 交错', () => {
  it('分步放行：两个都验证旧摘要后只放行第一个并记下已提交的新摘要，再放行第二个；摘要不被覆盖，两个 Cookie 对应有效会话', async () => {
    const { db } = testDb();
    const peppers = { keys: new Map([...PEPPERS.keys, ['v2', Buffer.alloc(32, 8)]]), current: 'v2' };
    const gates: (() => void)[] = [];
    let reached!: () => void;
    const both = new Promise<void>((resolve) => (reached = resolve));
    const { app } = appFor(db, {
      peppers,
      accepted: [LIGHT],
      concurrency: 10,
      afterVerify: () =>
        new Promise<void>((resolve) => {
          gates.push(resolve);
          if (gates.length === 2) reached();
        }),
    });
    const user = await seedAccount(db, { pepper: 'v1' });
    const digestOf = async () =>
      rowsOf<{ digest: string; pepper_version: string }>(
        await db.execute(
          sql`SELECT digest, pepper_version FROM auth_password_credentials WHERE user_id = ${user.id}::uuid`,
        ),
      )[0]!;
    const before = await digestOf();
    const pair = [1, 2].map(() => login(app, { login: user.login, password: PASSWORD, rememberMe: false }));
    await both; // 两个都已验证旧摘要、尚未进入 T2
    gates[0]!();
    const first = await Promise.race(pair.map((p, i) => p.then((res) => ({ i, res }))));
    expect(first.res.status).toBe(200);
    const committed = await digestOf(); // 先提交者已升级
    expect(committed.pepper_version).toBe('v2');
    expect(committed.digest).not.toBe(before.digest);
    gates[1]!();
    const second = await pair[1 - first.i]!;
    expect(second.status).toBe(200);
    expect(await digestOf()).toEqual(committed); // 后提交者的升级 CAS 未命中，没有覆盖
    const live = rowsOf<{ token: string }>(
      await db.execute(sql`SELECT encode(token_hash, 'hex') AS token FROM auth_sessions
        WHERE user_id = ${user.id}::uuid AND revoked_at IS NULL`),
    ).map((r) => r.token);
    expect(live.sort()).toEqual([sha256(tokenOf(first.res)), sha256(tokenOf(second))].sort());
    const counters = rowsOf<{ failures: number; locks: number }>(
      await db.execute(sql`SELECT
        (SELECT coalesce(sum(confirmed_failures), 0)::int FROM auth_login_throttles) AS failures,
        (SELECT count(*)::int FROM auth_security_events WHERE kind = 'locked') AS locks`),
    )[0]!;
    expect(counters).toEqual({ failures: 0, locks: 0 });
  });
});
