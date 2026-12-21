/**
 * B-01 S1c-1a（S1-14、S1-15，设计 §5.5.3 片边界）：仅装 S1 迁移的真 PG 上，停用即时撤销会话、重聘不恢复；登录与停用交错。
 * 交错靠“确认对方已在库里等锁”推进（pg_stat_activity 的 Lock 等待），不靠固定睡眠。认证清理任务子句归 S1a-3。PGlite 单连接跳过。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { type Db, getUser, permissionUserPersonLinks, setUserStatus, sql, withPlatform, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { employmentSession } from './AC-EMP-support.js';
import { appFor, BASE, login, PASSWORD, seedAccount, shape } from './support/auth-login.js';
import { member, newTenant, rowsOf, stateOf } from './support/auth-s1a.js';
import { hashOf, MINUTE, plantSession, sessionApp, sessionByToken } from './support/auth-session.js';
import { cmd } from './support/tenant-api.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const testDb = useTestDb();

async function waitUntilBlocked(db: Db, n: number, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const [row] = rowsOf<{ n: number }>(
      await db.execute(sql`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`),
    );
    if ((row?.n ?? 0) >= n) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

const disable = async (db: Db, userId: string) =>
  setUserStatus(db, { userId, status: 'disabled', expectedRevision: (await getUser(db, userId))!.revision }, cmd());
const sessionsOf = async (db: Db, userId: string) =>
  rowsOf<{ n: number }>(
    await db.execute(sql`SELECT count(*)::int AS n FROM auth_sessions WHERE user_id = ${userId}::uuid`),
  )[0]!.n;

describe.skipIf(testDbMode() !== 'pg')('AC-AUTH-S1c1-disable（S1-14）：停用与重聘', () => {
  it('setUserStatus 停用后已有会话立即 401；经 0184 重聘恢复 active 后旧会话仍 401', async () => {
    const { db } = testDb();
    const api = await sessionApp(db);
    const world = await employmentSession(db, 's1c1-rehire');
    const person = await world.employee();
    await withTenant(db, world.tenant.id, (tx) =>
      tx
        .insert(permissionUserPersonLinks)
        .values({ tenantId: world.tenant.id, userId: world.user.id, employeeId: person.id }),
    );
    const { token } = await plantSession(db, world.user.id);
    api.clock.now = BASE + MINUTE;
    expect((await api.probe(token, world.tenant.id)).status).toBe(200);

    const disabled = await disable(db, world.user.id);
    expect((await api.probe(token, world.tenant.id)).status).toBe(401);
    const outcome = await withTenant(db, world.tenant.id, async (tx) =>
      rowsOf<{ outcome: string }>(
        await tx.execute(sql`SELECT * FROM tenant_rehire_enable_account(${world.user.id}::uuid, ${disabled.revision},
          NULL, ${randomUUID()})`),
      ),
    );
    expect(outcome[0]?.outcome).toBe('enabled');
    expect((await getUser(db, world.user.id))?.status).toBe('active');
    expect((await api.probe(token, world.tenant.id)).status).toBe(401);
    expect((await api.session(token)).status).toBe(401);
  });
});

describe.skipIf(testDbMode() !== 'pg')('AC-AUTH-S1c1-disable（S1-15）：登录与停用交错', () => {
  it('登录读到代次后暂停，停用先提交：登录同形 401、无会话行', async () => {
    const { db } = testDb();
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { app } = appFor(db, { afterVerify: () => (reached(), gate) });
    const user = await seedAccount(db);
    const pending = login(app, { login: user.login, password: PASSWORD, rememberMe: false });
    await paused;
    await disable(db, user.id);
    release();
    const res = await pending;
    const { app: plain } = appFor(db);
    const reference = await login(plain, {
      login: `absent-${randomUUID()}@example.com`,
      password: PASSWORD,
      rememberMe: false,
    });
    expect(await shape(res)).toEqual(await shape(reference));
    expect(await sessionsOf(db, user.id)).toBe(0);
  });

  it('登录落定先持账号锁：停用等待；停用提交后该会话已撤销，Cookie 访问 401', async () => {
    const { db } = testDb();
    const api = await sessionApp(db);
    const user = await seedAccount(db);
    const tenant = await newTenant(db);
    await member(db, tenant.id, user.id);
    const token = randomBytes(32).toString('base64url');
    const epoch = (await stateOf(db, user.id))!.epoch;
    let hold!: () => void;
    const held = new Promise<void>((resolve) => (hold = resolve));
    let issued!: () => void;
    const inside = new Promise<void>((resolve) => (issued = resolve));
    const settle = withPlatform(db, async (tx) => {
      const [row] = rowsOf<{ value: string | null }>(
        await tx.execute(sql`SELECT auth_issue_session(${user.id}::uuid, ${user.login},
          ${epoch}::bigint,
          decode(${hashOf(token)}, 'hex'), false, ${new Date(BASE).toISOString()}::timestamptz, 's1-15') AS value`),
      );
      expect(row?.value).not.toBeNull();
      issued();
      await held;
    });
    await inside;
    let disabledFirst = false;
    const disabling = disable(db, user.id).then(() => (disabledFirst = true));
    expect(await waitUntilBlocked(db, 1, 30_000)).toBe(true);
    expect(disabledFirst).toBe(false);
    hold();
    await settle;
    await disabling;
    expect(await sessionByToken(db, token)).toMatchObject({ revoked: true, reason: 'user_disabled' });
    api.clock.now = BASE + MINUTE;
    expect((await api.probe(token, tenant.id)).status).toBe(401);
  });
});
