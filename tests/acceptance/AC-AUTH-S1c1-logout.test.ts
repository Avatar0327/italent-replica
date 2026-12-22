/** B-01 S1c-1a（S1-09、S1-12，设计 §4.5、§3.x 安全事件）：登出四个分支一律 204 + 清 Cookie；安全事件与零台账写入。 */
import { randomBytes } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { login, PASSWORD, seedAccount } from './support/auth-login.js';
import { member, newTenant, rowsOf } from './support/auth-s1a.js';
import { cookieParts, hashOf, ledgerWrites, sessionApp, sessionByToken } from './support/auth-session.js';

const testDb = useTestDb();

async function eventsOf(userId: string | null) {
  // 锁定事件按账号键（HMAC）记，不带 user_id（0271）：传 null 取锁定事件，本用例只有一个账号被锁
  const where = userId ? sql`user_id = ${userId}::uuid` : sql`kind = 'locked'`;
  return rowsOf<{ kind: string; detail: unknown; session: string | null }>(
    await testDb().db.execute(sql`SELECT kind, detail, session_id::text AS session FROM auth_security_events
      WHERE ${where} ORDER BY occurred_at, kind`),
  );
}

describe.each([
  ['生产', true],
  ['开发', false],
])('AC-AUTH-S1c1-logout（S1-09）%s模式：四个分支都 204，清除 Cookie 属性与签发时逐项相同', (_label, production) => {
  it('有效会话 / 无 Cookie / 令牌无效 / 已撤销：204 + no-store + 同名 Max-Age=0；登出后同一令牌 401', async () => {
    const { db } = testDb();
    const api = await sessionApp(db, { production });
    const user = await seedAccount(db);
    const issued = await login(api.app as never, { login: user.login, password: PASSWORD, rememberMe: false });
    const token = cookieParts(issued).value!;
    const tenant = await newTenant(db);
    await member(db, tenant.id, user.id);
    expect((await api.probe(token, tenant.id)).status).toBe(200);

    const branches = [
      ['有效会话', token],
      ['无 Cookie', undefined],
      ['令牌无效', 'B'.repeat(43)],
      ['畸形令牌', '%%%'],
      ['已撤销', token],
    ] as const;
    for (const [branch, value] of branches) {
      const res = await api.logout(value);
      expect([branch, res.status, res.headers.get('cache-control'), await res.text()]).toEqual([
        branch,
        204,
        'no-store',
        '',
      ]);
      const cleared = cookieParts(res);
      expect({ branch, ...cleared }).toEqual({
        branch,
        name: api.name,
        value: '',
        attrs: cookieParts(issued).attrs,
        maxAge: 'Max-Age=0',
      });
    }
    expect(cookieParts(issued).attrs).toEqual(
      production ? ['HttpOnly', 'Path=/', 'SameSite=Strict', 'Secure'] : ['HttpOnly', 'Path=/', 'SameSite=Strict'],
    );
    expect((await api.probe(token, tenant.id)).status).toBe(401);
    expect((await api.session(token)).status).toBe(401);
    expect(await sessionByToken(db, token)).toMatchObject({ revoked: true, reason: 'logout' });
  });
});

describe('AC-AUTH-S1c1-logout（S1-12）：安全事件与零台账写入', () => {
  it('成功 / 登出 / 锁定各一条事件，失败不逐条记；无会话分支什么都不写；detail 无秘密；台账与审计零写入', async () => {
    const { db } = testDb();
    const api = await sessionApp(db);
    const user = await seedAccount(db);
    const tenant = await newTenant(db);
    await member(db, tenant.id, user.id);
    const locked = await seedAccount(db); // 种子账号会写平台台账，须在取基线之前建好
    const before = await ledgerWrites(db, tenant.id);

    const token = await api.signIn(user.login);
    const session = (await sessionByToken(db, token))!;
    const wrong = await login(api.app as never, { login: user.login, password: 'wrong', rememberMe: false });
    expect(wrong.status).toBe(401);
    expect((await api.logout(token)).status).toBe(204);
    for (const value of [undefined, 'C'.repeat(43), token]) expect((await api.logout(value)).status).toBe(204);
    const events = await eventsOf(user.id);
    expect(events.map((e) => e.kind).sort()).toEqual(['login_succeeded', 'logout']);
    expect(events.find((e) => e.kind === 'logout')).toEqual({
      kind: 'logout',
      detail: { reason: 'self' },
      session: session.id,
    });

    for (let i = 0; i < 5; i += 1)
      await login(api.app as never, { login: locked.login, password: 'wrong', rememberMe: false });
    expect((await eventsOf(null)).map((e) => e.kind)).toEqual(['locked']);

    const text = JSON.stringify([...(await eventsOf(user.id)), ...(await eventsOf(null))]);
    for (const secret of [token, hashOf(token), PASSWORD]) expect(text).not.toContain(secret);
    expect(await ledgerWrites(db, tenant.id)).toBe(before);
  });

  it('编码规范但库中无对应会话的令牌：204 + 清 Cookie，零写入（无事件、无撤销、台账不变）', async () => {
    const { db } = testDb();
    const api = await sessionApp(db);
    const user = await seedAccount(db);
    const tenant = await newTenant(db);
    await member(db, tenant.id, user.id);
    const token = await api.signIn(user.login);
    const before = [await ledgerWrites(db, tenant.id), await eventsOf(user.id)];
    const unknown = randomBytes(32).toString('base64url'); // 规范 32 字节 base64url，通过 Cookie 解析，库中未命中
    expect(await sessionByToken(db, unknown)).toBeUndefined();
    const res = await api.logout(unknown);
    expect([res.status, res.headers.get('cache-control')]).toEqual([204, 'no-store']);
    expect(cookieParts(res)).toMatchObject({ name: api.name, value: '', maxAge: 'Max-Age=0' });
    expect([await ledgerWrites(db, tenant.id), await eventsOf(user.id)]).toEqual(before);
    expect(await sessionByToken(db, token)).toMatchObject({ revoked: false });
  });
});
