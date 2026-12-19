/** B-01 S1b-2（设计 §5.2、§5.4、§5.5、§7.1、§8、§12.1）：POST /api/auth/login 的签发、同形失败、锁定与 F-498。 */
import { isLoginNameUsable } from '@italent/domain';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import {
  kdfCallCount,
  kdfCallsByTier,
  resetKdfCallCount,
  dummyDigest,
} from '../../apps/api/src/modules/survey360/credentials.js';
import { readPeppers } from '../../apps/api/src/modules/auth/login-config.js';
import { rowsOf } from './support/auth-s1a.js';
import {
  appFor,
  BASE,
  LIGHT,
  LIGHT_OLD,
  login,
  PASSWORD,
  PEPPERS,
  seedAccount,
  seedImported,
  sha256,
  shape,
  tokenOf,
} from './support/auth-login.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const sessionsOf = async (userId: string) =>
  rowsOf<{
    token: string;
    remember_me: boolean;
    created: string;
    expires: string;
    epoch: string;
    bucket: string | null;
    revoked: string | null;
  }>(
    await testDb().db.execute(sql`SELECT encode(token_hash, 'hex') AS token, remember_me,
      created_at::text AS created, credential_epoch::text AS epoch,
      (extract(epoch FROM absolute_expires_at) * 1000)::bigint::text AS expires,
      client_bucket AS bucket, revoked_at::text AS revoked
      FROM auth_sessions WHERE user_id = ${userId}::uuid ORDER BY created_at, id`),
  );

describe('AC-AUTH-S1b2-01（S1-01）：正确凭据登录', () => {
  it('生产模式 Cookie 名称与属性逐项断言；不勾 / 勾“记住我”的 Max-Age 与 absolute_expires_at；库里只有令牌哈希', async () => {
    const { db } = testDb();
    const { app } = appFor(db);
    const plain = await seedAccount(db);
    const res = await login(app, { login: ` ${plain.login.toUpperCase()} `, password: PASSWORD, rememberMe: false });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(/^__Host-italent_session=[A-Za-z0-9_-]{43}; /);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/');
    expect(cookie).not.toMatch(/Domain=|Max-Age|Expires/i);
    const expiresAt = new Date(BASE + 12 * 3_600_000).toISOString();
    expect(await res.json()).toEqual({ expiresAt });
    const [row] = await sessionsOf(plain.id);
    expect(row).toMatchObject({ token: sha256(tokenOf(res)), remember_me: false });
    expect(Number(row!.expires)).toBe(BASE + 12 * 3_600_000);
    expect(JSON.stringify(rowsOf(await db.execute(sql`SELECT * FROM auth_sessions`)))).not.toContain(tokenOf(res));

    const kept = await login(app, { login: plain.login, password: PASSWORD, rememberMe: true });
    expect(kept.headers.get('set-cookie')).toContain(`Max-Age=${24 * 3600}`);
    expect(await kept.json()).toEqual({ expiresAt: new Date(BASE + 24 * 3_600_000).toISOString() });
    expect(kept.headers.get('set-cookie')).not.toMatch(/Expires/i);
    const rows = await sessionsOf(plain.id);
    const keptRow = rows.find((r) => r.token === sha256(tokenOf(kept)));
    expect(keptRow).toMatchObject({ remember_me: true });
    expect(Number(keptRow!.expires)).toBe(BASE + 24 * 3_600_000);
    expect(JSON.stringify(rows)).not.toContain(tokenOf(kept));
  });

  it('开发 / 测试模式 Cookie 名为 italent_session 且无 Secure；成功写 login_succeeded 事件（detail 仅 rememberMe）', async () => {
    const { db } = testDb();
    const { app } = appFor(db, { production: false });
    const user = await seedAccount(db);
    const res = await login(app, { login: user.login, password: PASSWORD, rememberMe: true });
    expect(res.headers.get('set-cookie')).toMatch(/^italent_session=/);
    expect(res.headers.get('set-cookie')).not.toContain('Secure');
    const events = rowsOf<{ kind: string; detail: unknown }>(
      await db.execute(sql`SELECT kind, detail FROM auth_security_events WHERE user_id = ${user.id}::uuid`),
    );
    expect(events).toEqual([{ kind: 'login_succeeded', detail: { rememberMe: true } }]);
  });

  it('每人最多 5 个有效会话：第 6 个签发后最早的以 evicted 撤销；登录不沿用请求带来的 Cookie', async () => {
    const { db } = testDb();
    const { app, clock } = appFor(db);
    const user = await seedAccount(db);
    for (let i = 0; i < 6; i += 1) {
      clock.now += 1000;
      const res = await login(
        app,
        { login: user.login, password: PASSWORD, rememberMe: false },
        { cookie: '__Host-italent_session=old' },
      );
      expect(res.status).toBe(200);
    }
    const rows = rowsOf<{ revoke_reason: string | null }>(
      await db.execute(
        sql`SELECT revoke_reason FROM auth_sessions WHERE user_id = ${user.id}::uuid ORDER BY created_at`,
      ),
    );
    expect(rows.map((r) => r.revoke_reason)).toEqual(['evicted', null, null, null, null, null]);
  });

  it('淘汰只在签发前仍有效的旧会话里选：同一毫秒连续签发，每次新行都有效、始终恰好 5 个有效', async () => {
    const { db } = testDb();
    const { app } = appFor(db, { limits: { account_ip: 100, account: 100 } });
    const user = await seedAccount(db);
    for (let i = 0; i < 20; i += 1) {
      const res = await login(app, { login: user.login, password: PASSWORD, rememberMe: false });
      expect(res.status).toBe(200);
      const live = (await sessionsOf(user.id)).filter((r) => r.revoked === null).map((r) => r.token);
      expect(live, `第 ${i + 1} 次`).toContain(sha256(tokenOf(res))); // 旧写法按 id 倒序，会以 1/6 概率淘汰刚签发的行
      expect(live).toHaveLength(Math.min(i + 1, 5));
    }
  });

  it('已空闲过期（超 2 小时未活动）的旧会话不占名额：不再淘汰有效会话', async () => {
    const { db } = testDb();
    const { app, clock } = appFor(db);
    const user = await seedAccount(db);
    for (let i = 0; i < 5; i += 1) {
      clock.now += 1000;
      expect((await login(app, { login: user.login, password: PASSWORD, rememberMe: false })).status).toBe(200);
    }
    await db.execute(sql`UPDATE auth_sessions SET last_seen_at = last_seen_at - interval '3 hours'
      WHERE user_id = ${user.id}::uuid AND id IN (SELECT id FROM auth_sessions WHERE user_id = ${user.id}::uuid
        ORDER BY created_at LIMIT 2)`);
    clock.now += 1000;
    expect((await login(app, { login: user.login, password: PASSWORD, rememberMe: false })).status).toBe(200);
    const rows = await sessionsOf(user.id);
    expect(rows.filter((r) => r.revoked !== null)).toEqual([]); // 3 个有效 + 2 个已过期 + 1 个新，无人被淘汰
  });

  it('摘要升级：旧 pepper 版本与旧参数档登录成功后换成当前版本与当前档；升级后仍可登录', async () => {
    const { db } = testDb();
    const peppers = { keys: new Map([...PEPPERS.keys, ['v2', Buffer.alloc(32, 8)]]), current: 'v2' };
    const { app } = appFor(db, { peppers, accepted: [LIGHT, LIGHT_OLD] });
    const user = await seedAccount(db, { params: LIGHT_OLD, pepper: 'v1' });
    const before = kdfCallCount();
    expect((await login(app, { login: user.login, password: PASSWORD, rememberMe: false })).status).toBe(200);
    expect(kdfCallCount() - before).toBe(3); // 受理两档各一次校验 + 升级重算一次
    const [cred] = rowsOf<{ digest: string; pepper_version: string }>(
      await db.execute(
        sql`SELECT digest, pepper_version FROM auth_password_credentials WHERE user_id = ${user.id}::uuid`,
      ),
    );
    expect(cred!.pepper_version).toBe('v2');
    expect(cred!.digest.startsWith(`scrypt$${LIGHT.N}$${LIGHT.r}$${LIGHT.p}$`)).toBe(true);
    expect((await login(app, { login: user.login, password: PASSWORD, rememberMe: false })).status).toBe(200);
  });
});

describe('AC-AUTH-S1b2-02（S1-03）：八类失败同形，KDF 次数与参数档相同', () => {
  it('不存在 / 空登录名 / 虚拟登录名 / 停用 / 无凭据 / 无上下文 / 密码错 / 摘要损坏 / 参数不受理 / pepper 未知：同形 401、各恰好 1 次 KDF、无会话行', async () => {
    const { db } = testDb();
    await dummyDigest(LIGHT_OLD); // 先以别的参数档预热 360 的哑摘要，B-01 仍按自己的档执行
    const { app } = appFor(db);
    const cases = [
      { name: '不存在', body: { login: `nobody-${uniqueSuffix()}@example.com`, password: PASSWORD } },
      { name: '空登录名', body: { login: '', password: PASSWORD } },
      { name: '密码错', seed: {}, password: 'wrong password 123' },
      { name: '停用', seed: { status: 'disabled' as const } },
      { name: '无凭据', seed: { credential: 'none' as const } },
      { name: '无上下文', seed: { context: 'none' as const } },
      { name: '摘要损坏', seed: { credential: 'corrupt' as const } },
      { name: '参数不受理', seed: { params: LIGHT_OLD } },
      { name: 'pepper 未知', seed: { pepper: 'v9' } },
      { name: '虚拟登录名', seed: { email: `va-${uniqueSuffix()}@virtualaccount.invalid` } },
    ];
    const shapes: unknown[] = [];
    for (const item of cases) {
      const account = item.seed ? await seedAccount(db, item.seed) : undefined;
      const body = item.body ?? { login: account!.login, password: item.password ?? PASSWORD };
      const login0 = kdfCallCount();
      const res = await login(app, { ...body, rememberMe: false });
      expect({ name: item.name, kdf: kdfCallCount() - login0 }).toEqual({ name: item.name, kdf: 1 });
      expect(res.status, item.name).toBe(401);
      shapes.push(await shape(res));
      if (account) expect(await sessionsOf(account.id), item.name).toEqual([]);
    }
    expect(new Set(shapes.map((s) => JSON.stringify(s))).size).toBe(1);
    expect(shapes[0]).toMatchObject({ body: expect.stringContaining('账号或密码错误') });
  });
});

describe('AC-AUTH-S1b2-02a（S1-03 / P2-3）：pepper 配置严格解析', () => {
  const good = Buffer.alloc(32, 7).toString('base64');
  const env = (peppers: string, current = 'v1') => ({
    AUTH_PASSWORD_PEPPERS: peppers,
    AUTH_PASSWORD_PEPPER_CURRENT: current,
  });
  const bad: [string, ReturnType<typeof env>][] = [
    ['多余字段', env(`v1:${good}:extra`)],
    ['版本不合规', env(`v 1:${good}`, 'v 1')],
    ['长度不足', env(`v1:${Buffer.alloc(31, 7).toString('base64')}`)],
    ['当前版本不在列表', env(`v1:${good}`, 'v2')],
    ['版本重复', env(`v1:${good},v1:${good}`)],
    ['同列表里夹带一项坏的', env(`v1:${good},v2:short`)],
    ['非 base64 字符', env('v1:!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!')],
  ];
  it('合格配置被接受', () => {
    expect(readPeppers(env(`v1:${good},v2.b-3:${good}`, 'v2.b-3'))?.current).toBe('v2.b-3');
  });
  it.each(bad)('%s：返回 undefined；登录走哑摘要，正确密码也同形 401、无会话行', async (_name, config) => {
    expect(readPeppers(config)).toBeUndefined();
    const { db } = testDb();
    const { app } = appFor(db, { peppers: readPeppers(config) });
    const ordinary = await seedAccount(db);
    const user = await seedAccount(db);
    const wrong = await login(app, { login: ordinary.login, password: 'wrong password 123', rememberMe: false });
    const right = await login(app, { login: user.login, password: PASSWORD, rememberMe: false });
    expect(right.status).toBe(401);
    expect(await shape(right)).toEqual(await shape(wrong));
    expect(await sessionsOf(user.id)).toEqual([]);
  });
});

describe('AC-AUTH-S1b2-02c（S1-03 / P2-3，DEC-1408）：base64 只收规范形式，畸形按缺失处理', () => {
  // 0xfb 字节在标准字母表里产生 + 和 /，才能区分 URL-safe 字母表；32 字节规范串末尾恰好一个 =
  const bytes = Buffer.alloc(32, 0xfb);
  const canonical = bytes.toString('base64');
  const variants: [string, string][] = [
    ['多一个 =', `${canonical}=`],
    ['少填充', canonical.replace(/=+$/, '')],
    ['中间夹 =', `${canonical.slice(0, 20)}=${canonical.slice(21)}`],
    ['URL-safe 字母表', canonical.replace(/\+/g, '-').replace(/\//g, '_')],
  ];
  const config = (encoded: string) => ({ AUTH_PASSWORD_PEPPERS: `v1:${encoded}`, AUTH_PASSWORD_PEPPER_CURRENT: 'v1' });
  const tiers = { [`${LIGHT.N}/${LIGHT.r}/${LIGHT.p}`]: 1, [`${LIGHT_OLD.N}/${LIGHT_OLD.r}/${LIGHT_OLD.p}`]: 1 };

  it('规范串被接受：同一密钥的账号可登录（对照组）', async () => {
    const { db } = testDb();
    const user = await seedAccount(db, { key: bytes });
    const { app } = appFor(db, { peppers: readPeppers(config(canonical)), accepted: [LIGHT, LIGHT_OLD] });
    expect((await login(app, { login: user.login, password: PASSWORD, rememberMe: false })).status).toBe(200);
  });

  it.each(variants)(
    '%s：经环境配置入口走真实登录，正确密码也同形 401、无会话，每个受理档哑摘要 KDF 各一次',
    async (_n, encoded) => {
      const { db } = testDb();
      const user = await seedAccount(db, { key: bytes });
      const ordinary = await seedAccount(db);
      const peppers = readPeppers(config(encoded));
      expect(peppers).toBeUndefined();
      const { app } = appFor(db, { peppers, accepted: [LIGHT, LIGHT_OLD] });
      const wrong = await login(app, { login: ordinary.login, password: 'wrong password 123', rememberMe: false });
      resetKdfCallCount();
      const right = await login(app, { login: user.login, password: PASSWORD, rememberMe: false });
      expect(right.status).toBe(401);
      expect(Object.fromEntries(kdfCallsByTier())).toEqual(tiers);
      expect(await shape(right)).toEqual(await shape(wrong));
      expect(await sessionsOf(user.id)).toEqual([]);
    },
  );
});

describe('AC-AUTH-S1b2-02b（S1-03）：T2 复验失败与失败路径不读租户业务表', () => {
  it.each([
    ['停用', (id: string) => sql`UPDATE users SET status = 'disabled' WHERE id = ${id}::uuid`],
    [
      '代次推进',
      (id: string) =>
        sql`UPDATE auth_account_state SET credential_epoch = credential_epoch + 1 WHERE user_id = ${id}::uuid`,
    ],
    ['凭据撤销', (id: string) => sql`DELETE FROM auth_password_credentials WHERE user_id = ${id}::uuid`],
  ])('验证通过后账号被%s：T2 锁内复验失败 → 同形 401、无会话行', async (_name, mutate) => {
    const { db } = testDb();
    let armed = '';
    const { app } = appFor(db, {
      afterVerify: async () => {
        const id = armed;
        armed = '';
        if (id) await db.execute(mutate(id));
      },
    });
    const [victim, other] = [await seedAccount(db), await seedAccount(db)];
    const wrong = await login(app, { login: other.login, password: 'wrong password 123', rememberMe: false });
    const counters = async () =>
      rowsOf<{ failures: number; leases: number; locks: number }>(
        await db.execute(sql`SELECT
          (SELECT coalesce(sum(confirmed_failures), 0)::int FROM auth_login_throttles) AS failures,
          (SELECT count(*)::int FROM auth_attempt_leases) AS leases,
          (SELECT count(*)::int FROM auth_security_events WHERE kind = 'locked') AS locks`),
      )[0]!;
    const before = await counters();
    armed = victim.id;
    const res = await login(app, { login: victim.login, password: PASSWORD, rememberMe: false });
    expect(res.status).toBe(401);
    expect(await shape(res)).toEqual(await shape(wrong));
    expect(await sessionsOf(victim.id)).toEqual([]);
    // §5.5.2：复验失败只归还预留，不计失败桶、不产生锁定事件，租约不残留
    expect(await counters()).toEqual(before);
  });

  it('资格探针与限频入口只引用 auth_* 表，失败路径不读成员关系 / 租户 / 运营表', async () => {
    const { db } = testDb();
    for (const fn of ['auth_login_eligibility', 'auth_reserve_login']) {
      const [row] = rowsOf<{ src: string }>(
        await db.execute(sql`SELECT prosrc AS src FROM pg_proc WHERE proname = ${fn}`),
      );
      expect(row!.src, fn).not.toMatch(/tenant_memberships|platform_operators|\btenants\b/);
    }
  });
});

describe('AC-AUTH-S1b2-03（F498-01 / F498-02）：F-498 登录名资格', () => {
  it('F498-01：0211“邮箱未占用”分支得虚拟登录名；恢复 active、有凭据后用实际登录名 + 正确密码仍同形 401，无会话行', async () => {
    const { db } = testDb();
    const { app } = appFor(db);
    const virtual = await seedImported(db, 'unclaimed');
    expect(virtual.login).toMatch(/^va-[0-9a-f]{32}@virtualaccount\.invalid$/);
    const ordinary = await seedAccount(db);
    const wrong = await login(app, { login: ordinary.login, password: 'wrong password 123', rememberMe: false });
    const right = await login(app, { login: virtual.login!, password: PASSWORD, rememberMe: false });
    expect(right.status).toBe(401);
    expect(await shape(right)).toEqual(await shape(wrong));
    expect(await sessionsOf(virtual.id)).toEqual([]);
  });

  it('F498-02：0211“邮箱已占用”分支得 NULL 登录名；显示名、ID、空串登录都同形 401，无会话行', async () => {
    const { db } = testDb();
    const { app } = appFor(db);
    const bare = await seedImported(db, 'claimed');
    expect(bare.login).toBeNull();
    const ordinary = await seedAccount(db);
    const wrong = await shape(
      await login(app, { login: ordinary.login, password: 'wrong password 123', rememberMe: false }),
    );
    for (const value of ['', '   ', '合成导入人员', bare.id, 'null']) {
      const res = await login(app, { login: value, password: PASSWORD, rememberMe: false });
      expect(res.status, value).toBe(401);
      expect(await shape(res), value).toEqual(wrong);
    }
    expect(await sessionsOf(bare.id)).toEqual([]);
  });

  it('isLoginNameUsable 边界：大小写、空格、子域名形式、空值', () => {
    const usable = (v: string | null | undefined) => isLoginNameUsable(v);
    expect([null, undefined, '', '  '].map(usable)).toEqual([false, false, false, false]);
    expect(usable('A@Example.com')).toBe(true);
    expect(usable(' va-1@VirtualAccount.INVALID ')).toBe(false);
    expect(usable('va-1@virtualaccount.invalid')).toBe(false);
    expect(usable('x@sub.virtualaccount.invalid')).toBe(true);
    expect(usable('x@virtualaccount.invalid.example.com')).toBe(true);
    expect(usable('x@notvirtualaccount.invalid')).toBe(true);
  });
});

describe('AC-AUTH-S1b2-04（S1-04 / S1-06）：经登录接口复验锁定与名额', () => {
  it('账号 × IP 锁：第 6 次即使密码正确也 429，Retry-After 与 unlockAt 一致、KDF 0；不存在账号同样被锁；到期恢复', async () => {
    const { db } = testDb();
    const { app, clock } = appFor(db);
    const user = await seedAccount(db);
    const ghost = `ghost-${uniqueSuffix()}@example.com`;
    for (const target of [user.login, ghost]) {
      for (let i = 0; i < 5; i += 1) {
        clock.now += 10;
        expect((await login(app, { login: target, password: 'wrong password 123', rememberMe: false })).status).toBe(
          401,
        );
      }
    }
    for (const target of [user.login, ghost]) {
      const before = kdfCallCount();
      const res = await login(app, { login: target, password: PASSWORD, rememberMe: false });
      expect(res.status).toBe(429);
      const body = (await res.json()) as { error: { code: string; details: { unlockAt: string } } };
      expect(body.error.code).toBe('AUTH_LOCKED');
      const wait = Math.ceil((Date.parse(body.error.details.unlockAt) - clock.now) / 1000);
      expect(Number(res.headers.get('retry-after'))).toBe(wait);
      expect(kdfCallCount() - before).toBe(0);
    }
    clock.now += 16 * 60_000;
    expect((await login(app, { login: user.login, password: PASSWORD, rememberMe: false })).status).toBe(200);
  });

  it('名额：已有 3 次确认失败，正确与错误请求占满最后两个名额，第三个请求 429 限频（无 unlockAt）；落定后正确请求签发、错误请求 401', async () => {
    const { db } = testDb();
    let hold = false;
    let held = 0;
    let release!: () => void;
    let reached!: () => void;
    const barrier = new Promise<void>((resolve) => (release = resolve));
    const both = new Promise<void>((resolve) => (reached = resolve));
    const { app } = appFor(db, {
      limits: { account_ip: 5 },
      concurrency: 10,
      afterVerify: async () => {
        if (!hold) return;
        held += 1;
        if (held === 2) reached();
        await barrier;
      },
    });
    const user = await seedAccount(db);
    const bad = { login: user.login, password: 'wrong password 123', rememberMe: false };
    const good = { login: user.login, password: PASSWORD, rememberMe: false };
    for (let i = 0; i < 3; i += 1) expect((await login(app, bad)).status).toBe(401);
    hold = true;
    const pair = [login(app, good), login(app, bad)];
    await both;
    const third = await login(app, bad);
    expect(third.status).toBe(429);
    const error = ((await third.json()) as { error: { code: string; details?: unknown } }).error;
    expect(error).toMatchObject({ code: 'REQUEST_RATE_LIMITED' });
    expect(error.details).toBeUndefined();
    release();
    const [ok, no] = await Promise.all(pair);
    expect([ok!.status, no!.status]).toEqual([200, 401]);
  });
});
