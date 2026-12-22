/**
 * B-01 S1a-3 升级（DEC-913）：迁移前已有会话、限频行、预留与安全事件；迁移后跑一轮 auth-maintenance，
 * 结果与新库口径一致（审查 P2-3 的会话两类谓词、限频只删已结束未锁窗口、事件 180 天）。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { runAuthMaintenance } from '../../apps/api/src/modules/auth/maintenance.js';
import { insertSession, newUser, rowsOf } from './support/auth-s1a.js';

const database = useTestDb({ migrateBefore: '_b01_s1a3_auth_maintenance' });
const NOW = new Date('2026-12-11T08:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();

it('S1a-3 升级：迁移前造的数据，迁移后一轮清理按同一口径删除 / 保留', async () => {
  const { db } = database();
  const rows = async <T>(q: ReturnType<typeof sql>) => rowsOf<T>(await db.execute(q));
  const defined = sql`SELECT p.proname FROM pg_proc p WHERE p.proname = 'auth_purge_expired'`;
  expect(await rows(defined)).toEqual([]);

  const user = (await newUser(db)).id;
  const session = (lastSeen: number, expires: number, revoked?: number) =>
    insertSession(db, user, {
      createdAt: new Date(at(-8 * DAY)),
      lastSeenAt: new Date(at(lastSeen)),
      expiresAt: new Date(at(expires)),
      ...(revoked === undefined ? {} : { revokedAt: new Date(at(revoked)), reason: 'logout' }),
    });
  await session(-10 * MINUTE, -MINUTE); // 未撤销、绝对过期 → 删
  await session(-2 * HOUR, 10 * HOUR); // 未撤销、空闲满 2 小时 → 删
  const live = await session(-10 * MINUTE, 10 * HOUR); // 有效 → 留
  const overlap = await session(-6 * DAY, -5 * DAY, -6 * DAY); // 撤销 6 天且绝对已过期 → 留
  await session(-8 * DAY, -7 * DAY, -7 * DAY); // 撤销满 7 天 → 删

  const throttle = async (window: number, locked: number | null) => {
    const key = randomBytes(32).toString('hex');
    await db.execute(sql`INSERT INTO auth_login_throttles (scope, key, window_started_at, locked_until)
      VALUES ('account', decode(${key}, 'hex'), ${at(window)}::timestamptz,
        ${locked === null ? null : at(locked)}::timestamptz)`);
    return `\\x${key}`;
  };
  await throttle(-HOUR, null); // 窗口已结束、未锁 → 删
  const inWindow = await throttle(-5 * MINUTE, null); // 窗口内 → 留
  const locked = await throttle(-HOUR, 5 * MINUTE); // 仍锁定 → 留
  await throttle(-HOUR, -MINUTE); // 锁已到期 → 解锁记事件后删

  const k = () => sql`decode(${randomBytes(32).toString('hex')}, 'hex')`;
  await db.execute(sql`INSERT INTO auth_attempt_leases (id, ip_key, account_key, account_ip_key, window_started_at,
      expires_at) VALUES (${randomUUID()}::uuid, ${k()}, ${k()}, ${k()}, ${at(-HOUR)}::timestamptz,
      ${at(-HOUR + MINUTE)}::timestamptz)`);
  const event = async (offset: number) =>
    (
      await rows<{ id: string }>(sql`INSERT INTO auth_security_events (kind, occurred_at, detail)
        VALUES ('logout', ${at(offset)}::timestamptz, '{"reason":"self"}'::jsonb) RETURNING id::text`)
    )[0]!.id;
  await event(-181 * DAY);
  const recent = await event(-179 * DAY);

  await database().migrate();
  const report = await runAuthMaintenance(db, { clock: () => NOW });

  expect(report).toEqual({ reclaim: 2, sessions: 3, throttles: 2, events: 1, failed: [] });
  const ids = async (table: string, column = 'id') =>
    (await rows<{ v: string }>(sql`SELECT ${sql.identifier(column)}::text AS v FROM ${sql.identifier(table)}`))
      .map((r) => r.v)
      .sort();
  expect(await ids('auth_sessions')).toEqual([live, overlap].sort());
  expect(await ids('auth_login_throttles', 'key')).toEqual([inWindow, locked].sort());
  expect(await ids('auth_attempt_leases')).toEqual([]);
  const events = await rows<{ id: string; kind: string }>(sql`SELECT id::text, kind FROM auth_security_events`);
  expect(events.filter((e) => e.kind === 'logout').map((e) => e.id)).toEqual([recent]);
  expect(events.filter((e) => e.kind === 'unlocked')).toHaveLength(1);
});
