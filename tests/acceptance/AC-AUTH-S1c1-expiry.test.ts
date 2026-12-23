/** B-01 S1c-1a（S1-08，设计 §5.4、§5.5.1）：空闲 2 小时、绝对 12 / 24 小时到点 401；过期与撤销不刷新；活动单调。 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { BASE, seedAccount } from './support/auth-login.js';
import { member, newTenant } from './support/auth-s1a.js';
import { HOUR, MINUTE, plantSession, sessionApp, sessionByToken } from './support/auth-session.js';

const testDb = useTestDb();

async function world() {
  const { db } = testDb();
  const api = await sessionApp(db);
  const user = await seedAccount(db);
  const tenant = await newTenant(db);
  await member(db, tenant.id, user.id);
  return { db, api, user, tenant };
}

describe('AC-AUTH-S1c1-expiry（S1-08）：空闲与绝对期限', () => {
  it('签发后 4 分钟内有一次有效活动，签发后满 2 小时仍可用（活动以服务端时钟刷新 last_seen_at）', async () => {
    const { db, api, user, tenant } = await world();
    const token = await api.signIn(user.login);
    api.clock.now = BASE + 3 * MINUTE;
    expect((await api.probe(token, tenant.id)).status).toBe(200);
    expect((await sessionByToken(db, token))?.lastSeen).toBe(BASE + 3 * MINUTE);
    api.clock.now = BASE + 2 * HOUR;
    expect((await api.probe(token, tenant.id)).status).toBe(200);
    expect((await sessionByToken(db, token))?.lastSeen).toBe(BASE + 2 * HOUR);
  });

  it('隔离夹具：距最后活动刚不足 2 小时成功，满 2 小时 401 且不推进 last_seen_at', async () => {
    const { db, api, user, tenant } = await world();
    const early = await plantSession(db, user.id);
    const late = await plantSession(db, user.id);
    api.clock.now = BASE + 2 * HOUR - 1;
    expect((await api.probe(early.token, tenant.id)).status).toBe(200);
    api.clock.now = BASE + 2 * HOUR;
    expect((await api.probe(late.token, tenant.id)).status).toBe(401);
    expect((await api.session(late.token)).status).toBe(401);
    expect((await sessionByToken(db, late.token))?.lastSeen).toBe(BASE);
  });

  it.each([
    [false, 12],
    [true, 24],
  ])('绝对期限（rememberMe=%s）%i 小时：期间持续活动也不滑动，到点即 401 且不刷新', async (remember, hours) => {
    const { db, api, user, tenant } = await world();
    const token = await api.signIn(user.login, remember);
    for (let h = 1; h < hours; h += 1) {
      api.clock.now = BASE + h * HOUR;
      expect((await api.probe(token, tenant.id)).status).toBe(200);
    }
    api.clock.now = BASE + hours * HOUR - 1;
    expect((await api.probe(token, tenant.id)).status).toBe(200);
    api.clock.now = BASE + hours * HOUR;
    expect((await api.probe(token, tenant.id)).status).toBe(401);
    expect((await api.session(token)).status).toBe(401);
    expect((await sessionByToken(db, token))?.lastSeen).toBe(BASE + hours * HOUR - 1);
  });

  it('已撤销的会话：租户、平台与会话资料三个入口都 401，last_seen_at 不变', async () => {
    const { db, api, user, tenant } = await world();
    const planted = await plantSession(db, user.id);
    await db.execute(sql`UPDATE auth_sessions SET revoked_at = ${new Date(BASE).toISOString()}::timestamptz,
      revoke_reason = 'logout' WHERE id = ${planted.id}::uuid`);
    api.clock.now = BASE + MINUTE;
    expect((await api.probe(planted.token, tenant.id)).status).toBe(401);
    expect((await api.platform(planted.token, tenant.id)).status).toBe(401);
    expect((await api.session(planted.token)).status).toBe(401);
    expect((await sessionByToken(db, planted.token))?.lastSeen).toBe(BASE);
  });

  it('代次不符的会话（签发后代次已推进）401，不刷新', async () => {
    const { db, api, user, tenant } = await world();
    const planted = await plantSession(db, user.id, { epoch: 99 });
    api.clock.now = BASE + MINUTE;
    expect((await api.probe(planted.token, tenant.id)).status).toBe(401);
    expect((await sessionByToken(db, planted.token))?.lastSeen).toBe(BASE);
  });

  it('并发请求时间一新一旧：两者都成功，last_seen_at 只单调增加（旧时间不覆盖新值）', async () => {
    const { db, api, user, tenant } = await world();
    const stale = await sessionApp(db, { clock: { now: BASE + 5 * MINUTE } });
    api.clock.now = BASE + 10 * MINUTE;
    const token = (await plantSession(db, user.id)).token;
    const [fresh, old] = await Promise.all([api.probe(token, tenant.id), stale.probe(token, tenant.id)]);
    expect([fresh.status, old.status]).toEqual([200, 200]);
    expect((await sessionByToken(db, token))?.lastSeen).toBe(BASE + 10 * MINUTE);
    expect((await stale.session(token)).status).toBe(200);
    expect((await sessionByToken(db, token))?.lastSeen).toBe(BASE + 10 * MINUTE);
  });
});
