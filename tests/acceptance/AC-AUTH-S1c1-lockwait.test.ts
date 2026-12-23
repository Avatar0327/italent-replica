/**
 * B-01 S1c-1a（S1-08、S1-09，设计 §5.5.1）：先取会话行锁，再按新快照及当前时钟复验；等锁期间过期则拒绝原请求。
 * 真 PG 两连接受控交错：连接 A 持会话行锁，确认 B 已在等锁后再跨过空闲期限才释放。应用不注入时钟（同生产），
 * 会话按真实时间植入。PGlite 单连接跳过。
 */
import { type Db, sql } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { seedAccount } from './support/auth-login.js';
import { member, newTenant, rowsOf } from './support/auth-s1a.js';
import { cookieParts, HOUR, ledgerWrites, plantSession, sessionApp } from './support/auth-session.js';
import { sessionByToken, waitUntilBlocked } from './support/auth-session.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const testDb = useTestDb();
const MARGIN = 1_000;

/** 连接 A：测试库连接（同 plantSession，平台角色无表权限）持该会话行锁直到 release；持锁失败时 held 立即拒绝。 */
function holdSessionRow(db: Db, sessionId: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let locked!: () => void;
  let failed!: (e: unknown) => void;
  const held = new Promise<void>((resolve, reject) => ((locked = resolve), (failed = reject)));
  const done = db.transaction(async (tx) => {
    await tx.execute(sql`SELECT 1 FROM auth_sessions WHERE id = ${sessionId}::uuid FOR UPDATE`);
    locked();
    await gate;
  });
  done.catch(failed);
  onTestFinished(release); // 断言中途失败也放锁，免得清库挂住
  return { held, release, done };
}

/** B 在等锁后，等到真实时间跨过空闲期限（最后活动 + 2 小时）再放 A。 */
async function crossIdleDeadline(db: Db, lastSeenAt: number) {
  expect(await waitUntilBlocked(db, 1, 30_000)).toBe(true);
  const rest = lastSeenAt + 2 * HOUR + 50 - Date.now();
  if (rest > 0) await new Promise((r) => setTimeout(r, rest));
}

const eventsOf = async (db: Db, userId: string) =>
  rowsOf<{ n: number }>(
    await db.execute(sql`SELECT count(*)::int AS n FROM auth_security_events WHERE user_id = ${userId}::uuid`),
  )[0]!.n;

async function world() {
  const { db } = testDb();
  const api = await sessionApp(db, { wallClock: true });
  const user = await seedAccount(db);
  const tenant = await newTenant(db);
  await member(db, tenant.id, user.id);
  const lastSeenAt = Date.now() - 2 * HOUR + MARGIN;
  const planted = await plantSession(db, user.id, { createdAt: lastSeenAt });
  return { db, api, user, tenant, lastSeenAt, planted };
}

describe.skipIf(testDbMode() !== 'pg')('AC-AUTH-S1c1-lockwait（S1-08、S1-09）：锁等待跨过期限', () => {
  it('活动刷新：准入通过后等会话行锁，锁释放时已过空闲期限 → 401，last_seen_at 不变', async () => {
    const { db, api, tenant, lastSeenAt, planted } = await world();
    const a = holdSessionRow(db, planted.id);
    await a.held;
    const pending = api.probe(planted.token, tenant.id);
    await crossIdleDeadline(db, lastSeenAt);
    a.release();
    await a.done;
    expect((await pending).status).toBe(401);
    expect((await sessionByToken(db, planted.token))?.lastSeen).toBe(lastSeenAt);
  });

  it('登出：等会话行锁期间过期 → 仍 204 并清 Cookie，但零写入（不撤销、无 logout 事件、台账不变）', async () => {
    const { db, api, user, tenant, lastSeenAt, planted } = await world();
    const before = [await ledgerWrites(db, tenant.id), await eventsOf(db, user.id)];
    const a = holdSessionRow(db, planted.id);
    await a.held;
    const pending = api.logout(planted.token);
    await crossIdleDeadline(db, lastSeenAt);
    a.release();
    await a.done;
    const res = await pending;
    expect([res.status, cookieParts(res).name, cookieParts(res).maxAge]).toEqual([204, api.name, 'Max-Age=0']);
    expect(await sessionByToken(db, planted.token)).toMatchObject({ revoked: false, reason: null });
    expect([await ledgerWrites(db, tenant.id), await eventsOf(db, user.id)]).toEqual(before);
  });
});
