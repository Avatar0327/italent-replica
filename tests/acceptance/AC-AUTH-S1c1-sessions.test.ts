/** B-01 S1c-1a（S1-10、S1-11，设计 §4.3、§5.4）：每人 5 个会话与会话固定；GET /api/auth/session 的内容与 401。 */
import { randomBytes } from 'node:crypto';
import { getTenant, setTenantStatus, sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { BASE, login, PASSWORD, seedAccount, tokenOf } from './support/auth-login.js';
import { makeOperator, member, newTenant, rowsOf, unmember } from './support/auth-s1a.js';
import { HOUR, MINUTE, sessionApp, sessionByToken } from './support/auth-session.js';
import { cmd, errorCode } from './support/tenant-api.js';

const testDb = useTestDb();

describe('AC-AUTH-S1c1-sessions（S1-10）：名额与会话固定', () => {
  it('第 6 个会话签发后最早的访问 401，其余 5 个仍 200', async () => {
    const { db } = testDb();
    const api = await sessionApp(db);
    const user = await seedAccount(db);
    const tenant = await newTenant(db);
    await member(db, tenant.id, user.id);
    const tokens: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      api.clock.now = BASE + i * MINUTE;
      tokens.push(await api.signIn(user.login));
    }
    expect((await api.probe(tokens[0]!, tenant.id)).status).toBe(401);
    for (const token of tokens.slice(1)) expect((await api.probe(token, tenant.id)).status).toBe(200);
  });

  it('带着旧 Cookie 登录：签发新令牌，与旧令牌不同；两者各自对应有效会话', async () => {
    const { db } = testDb();
    const api = await sessionApp(db);
    const user = await seedAccount(db);
    const tenant = await newTenant(db);
    await member(db, tenant.id, user.id);
    const old = await api.signIn(user.login);
    const res = await login(
      api.app as never,
      { login: user.login, password: PASSWORD, rememberMe: false },
      { cookie: `${api.name}=${old}` },
    );
    const fresh = tokenOf(res);
    expect([res.status, fresh.length, fresh === old]).toEqual([200, 43, false]);
    for (const token of [old, fresh]) expect((await api.probe(token, tenant.id)).status).toBe(200);
  });
});

describe('AC-AUTH-S1c1-sessions（S1-11）：GET /api/auth/session', () => {
  it('只列 active 成员关系与 active 租户；运营标记；expiresAt / rememberMe / passwordChangedAt；no-store；刷新活动', async () => {
    const { db } = testDb();
    const api = await sessionApp(db);
    const user = await seedAccount(db, { context: 'none' });
    const [kept, revoked, paused] = [await newTenant(db), await newTenant(db), await newTenant(db)];
    await member(db, kept.id, user.id);
    await member(db, paused.id, user.id);
    await unmember(db, revoked.id, user.id, (await member(db, revoked.id, user.id)).revision);
    const revision = (await getTenant(db, paused.id))!.revision;
    await setTenantStatus(db, { tenantId: paused.id, status: 'suspended', expectedRevision: revision }, cmd());
    const token = await api.signIn(user.login, true);

    api.clock.now = BASE + MINUTE;
    const res = await api.session(token);
    expect([res.status, res.headers.get('cache-control')]).toEqual([200, 'no-store']);
    const [row] = rowsOf<{ name: string; changed: string; login: string }>(
      await db.execute(sql`SELECT u.display_name AS name, u.email AS login,
        to_char(c.password_changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS changed
        FROM users u JOIN auth_password_credentials c ON c.user_id = u.id WHERE u.id = ${user.id}::uuid`),
    );
    expect(await res.json()).toEqual({
      user: { id: user.id, displayName: row!.name, login: row!.login },
      tenants: [{ id: kept.id, name: kept.name }],
      platformOperator: false,
      expiresAt: new Date(BASE + 24 * HOUR).toISOString(),
      rememberMe: true,
      passwordChangedAt: row!.changed,
    });
    expect((await sessionByToken(db, token))?.lastSeen).toBe(BASE + MINUTE);

    await makeOperator(db, user.id);
    const again = (await (await api.session(token)).json()) as { platformOperator: boolean; tenants: unknown[] };
    expect([again.platformOperator, again.tenants]).toEqual([true, [{ id: kept.id, name: kept.name }]]);
  });

  it('运营且无租户：tenants 为空，platformOperator 为 true；不勾“记住我”时 expiresAt 为签发后 12 小时', async () => {
    const { db } = testDb();
    const api = await sessionApp(db);
    const operator = await seedAccount(db, { context: 'operator' });
    const body = (await (await api.session(await api.signIn(operator.login))).json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      tenants: [],
      platformOperator: true,
      rememberMe: false,
      expiresAt: new Date(BASE + 12 * HOUR).toISOString(),
    });
  });

  it('无会话 / 令牌无效 / 已登出：401 UNAUTHENTICATED，带 no-store', async () => {
    const { db } = testDb();
    const api = await sessionApp(db);
    const user = await seedAccount(db);
    const token = await api.signIn(user.login);
    await api.logout(token);
    for (const value of [undefined, 'D'.repeat(43), token]) {
      const res = await api.session(value);
      expect([res.status, res.headers.get('cache-control'), await errorCode(res)]).toEqual([
        401,
        'no-store',
        'UNAUTHENTICATED',
      ]);
    }
  });

  it('编码规范但库中无对应会话的令牌：401 UNAUTHENTICATED，带 no-store', async () => {
    const api = await sessionApp(testDb().db);
    const res = await api.session(randomBytes(32).toString('base64url'));
    expect([res.status, res.headers.get('cache-control'), await errorCode(res)]).toEqual([
      401,
      'no-store',
      'UNAUTHENTICATED',
    ]);
  });
});
