/**
 * B-01 S1a-3 §3.9 平台任务 auth-maintenance：只删协议允许删除的行，每批有上限、可重复执行；
 * 失败计入共用失败计数（DEC-052）；会话谓词按审查 P2-3 分未撤销 / 已撤销两类，用真实时间关系覆盖重叠条件。
 * 同时覆盖 S1-14 的“认证清理任务可独立执行”子句：直接调用导出的 runAuthMaintenance。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { sql, withPlatform, withTenant } from '@italent/db';
import { pgErrorCode, useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAuthMaintenance, startAuthMaintenanceScheduler } from '../../apps/api/src/modules/auth/maintenance.js';
import { insertSession, newTenant, newUser, rowsOf } from './support/auth-s1a.js';

const testDb = useTestDb();
const NOW = new Date('2026-12-11T08:00:00.000Z');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);
const iso = (d: Date) => d.toISOString();
const run = (options: Partial<Parameters<typeof runAuthMaintenance>[1]> = {}) =>
  runAuthMaintenance(testDb().db, { clock: () => NOW, ...options });
const query = async <T>(q: ReturnType<typeof sql>) => rowsOf<T>(await testDb().db.execute(q));
const count = async (table: string) =>
  (await query<{ n: number }>(sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)}`))[0]!.n;

async function reset() {
  const { db } = testDb();
  for (const table of ['auth_sessions', 'auth_login_throttles', 'auth_attempt_leases', 'auth_security_events'])
    await db.execute(sql`DELETE FROM ${sql.identifier(table)}`);
}

async function throttle(window: Date, locked: Date | null = null, scope = 'account') {
  const key = randomBytes(32).toString('hex');
  await testDb().db.execute(sql`INSERT INTO auth_login_throttles (scope, key, window_started_at, request_count,
      confirmed_failures, locked_until, updated_at)
    VALUES (${scope}, decode(${key}, 'hex'), ${iso(window)}::timestamptz, 3, 5,
      ${locked ? iso(locked) : null}::timestamptz, ${iso(window)}::timestamptz)`);
  return key;
}

async function lease(expiresAt: Date) {
  const id = randomUUID();
  const k = () => sql`decode(${randomBytes(32).toString('hex')}, 'hex')`;
  await testDb().db.execute(sql`INSERT INTO auth_attempt_leases (id, ip_key, account_key, account_ip_key,
      window_started_at, expires_at) VALUES (${id}::uuid, ${k()}, ${k()}, ${k()},
      ${iso(at(-10 * MINUTE))}::timestamptz, ${iso(expiresAt)}::timestamptz)`);
  return id;
}

async function event(occurredAt: Date) {
  const [row] = await query<{ id: string }>(sql`INSERT INTO auth_security_events (kind, occurred_at, detail)
    VALUES ('logout', ${iso(occurredAt)}::timestamptz, '{"reason":"self"}'::jsonb) RETURNING id::text`);
  return row!.id;
}

const ids = async (table: string, column = 'id') =>
  (await query<{ v: string }>(sql`SELECT ${sql.identifier(column)}::text AS v FROM ${sql.identifier(table)}`))
    .map((r) => r.v)
    .sort();

afterEach(() => vi.restoreAllMocks());

describe('AC-AUTH-S1a3-01 会话：未撤销看绝对 / 空闲过期，已撤销只看 7 天保留期（审查 P2-3）', () => {
  it('六种时间关系逐条判定，含“撤销 6 天且绝对已过期”的重叠条件', async () => {
    await reset();
    const user = (await newUser(testDb().db)).id;
    const session = (over: Parameters<typeof insertSession>[2]) =>
      insertSession(testDb().db, user, { createdAt: at(-8 * DAY), lastSeenAt: at(-10 * MINUTE), ...over });
    const absoluteExpired = await session({ expiresAt: at(-MINUTE) });
    const idleFull = await session({ expiresAt: at(10 * HOUR), lastSeenAt: at(-2 * HOUR) });
    const idleAlmost = await session({ expiresAt: at(10 * HOUR), lastSeenAt: at(-2 * HOUR + SECOND) });
    const revokedSixExpired = await session({ expiresAt: at(-5 * DAY), revokedAt: at(-6 * DAY), reason: 'logout' });
    const revokedSeven = await session({ expiresAt: at(-6 * DAY), revokedAt: at(-7 * DAY), reason: 'logout' });
    const revokedSixLive = await session({ expiresAt: at(HOUR), revokedAt: at(-6 * DAY), reason: 'evicted' });

    const report = await run();

    expect(report.failed).toEqual([]);
    expect(report.sessions).toBe(3);
    const left = await ids('auth_sessions');
    expect(left).toEqual([idleAlmost, revokedSixExpired, revokedSixLive].sort());
    for (const gone of [absoluteExpired, idleFull, revokedSeven]) expect(left).not.toContain(gone);
  });
});

describe('AC-AUTH-S1a3-02 限频与预留：只删已结束且未锁的窗口；到期锁先解锁记事件再删除', () => {
  it('窗口已结束且未锁 → 删；窗口内 / 仍锁定 → 留；锁已到期 → 同一轮先记 unlocked 再删', async () => {
    await reset();
    await throttle(at(-15 * MINUTE)); // 窗口满 15 分钟已结束、未锁 → 删
    const inWindow = await throttle(at(-14 * MINUTE)); // 窗口内 → 留
    const stillLocked = await throttle(at(-HOUR), at(5 * MINUTE)); // 锁未到期 → 留
    const expiredLock = await throttle(at(-HOUR), at(-MINUTE), 'account_ip'); // 锁已到期 → 解锁后删
    const staleLease = await lease(at(-SECOND));
    const liveLease = await lease(at(MINUTE));
    expect(staleLease).not.toBe(liveLease);

    const report = await run();

    expect(report.failed).toEqual([]);
    expect(report.throttles).toBe(2);
    expect(await ids('auth_login_throttles', 'key')).toEqual([inWindow, stillLocked].map((k) => `\\x${k}`).sort());
    expect(await ids('auth_attempt_leases')).toEqual([liveLease]);
    const unlocked = await query<{ kind: string; occurred_at: Date | string; detail: unknown }>(
      sql`SELECT kind, occurred_at, detail FROM auth_security_events
        WHERE account_key = decode(${expiredLock}, 'hex')`,
    );
    expect(unlocked).toHaveLength(1);
    expect(unlocked[0]!.kind).toBe('unlocked');
    expect(new Date(unlocked[0]!.occurred_at).toISOString()).toBe(iso(NOW));
    expect(unlocked[0]!.detail).toEqual({ scope: 'account_ip', reason: 'expired' });
  });
});

describe('AC-AUTH-S1a3-03 安全事件保留 180 天（§3.5）', () => {
  it('181 天前的删除，179 天前的保留', async () => {
    await reset();
    await event(at(-181 * DAY));
    const recent = await event(at(-179 * DAY));
    const report = await run();
    expect(report.events).toBe(1);
    expect(await ids('auth_security_events')).toEqual([recent]);
  });
});

describe('AC-AUTH-S1a3-04 每批有上限、可重复执行', () => {
  async function seed(n: number) {
    const user = (await newUser(testDb().db)).id;
    for (let i = 0; i < n; i++) {
      await insertSession(testDb().db, user, { createdAt: at(-DAY), lastSeenAt: at(-DAY), expiresAt: at(-HOUR) });
      await throttle(at(-HOUR - i * MINUTE));
      await lease(at(-SECOND));
      await event(at(-200 * DAY));
    }
  }

  it('batchSize=2、maxBatches=1：每步单轮只处理 2 行；连跑清完后再跑删 0 行、不报错', async () => {
    await reset();
    await seed(5);
    const once = { batchSize: 2, maxBatches: 1 };
    expect(await run(once)).toEqual({ reclaim: 2, sessions: 2, throttles: 2, events: 2, failed: [] });
    expect(await count('auth_sessions')).toBe(3);
    expect(await run(once)).toEqual({ reclaim: 2, sessions: 2, throttles: 2, events: 2, failed: [] });
    expect(await run(once)).toEqual({ reclaim: 1, sessions: 1, throttles: 1, events: 1, failed: [] });
    expect(await run(once)).toEqual({ reclaim: 0, sessions: 0, throttles: 0, events: 0, failed: [] });
    for (const table of ['auth_sessions', 'auth_login_throttles', 'auth_attempt_leases', 'auth_security_events'])
      expect(await count(table)).toBe(0);
  });

  it('批满就继续下一批，直到不足一批或达到 maxBatches', async () => {
    await reset();
    await seed(5);
    expect(await run({ batchSize: 2, maxBatches: 2 })).toMatchObject({ sessions: 4, events: 4 });
    expect(await run({ batchSize: 2 })).toEqual({ reclaim: 1, sessions: 1, throttles: 1, events: 1, failed: [] });
    expect(await run()).toEqual({ reclaim: 0, sessions: 0, throttles: 0, events: 0, failed: [] });
  });
});

describe('AC-AUTH-S1a3-05 一步失败不影响其余步骤，计入 auth-maintenance 失败次数，全部成功后复位', () => {
  const failures = async () =>
    (
      await query<{ count: number }>(
        sql`SELECT count::int AS count FROM platform_job_failure_counts WHERE job = 'auth-maintenance'`,
      )
    )[0]?.count;

  it('sessions 步骤抛错：限频、事件照常清理；次数 +1；下一轮全部成功后复位为 0', async () => {
    const { db } = testDb();
    await reset();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = (await newUser(db)).id;
    await insertSession(db, user, { lastSeenAt: at(-DAY), expiresAt: at(-HOUR) });
    await throttle(at(-HOUR));
    await event(at(-200 * DAY));
    await db.execute(sql`CREATE FUNCTION s1a3_fail_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 's1a3 injected failure'; END $$`);
    await db.execute(sql`CREATE TRIGGER s1a3_fail BEFORE DELETE ON auth_sessions
      FOR EACH ROW EXECUTE FUNCTION s1a3_fail_delete()`);
    try {
      const broken = await run();
      expect(broken).toEqual({ reclaim: 0, sessions: 0, throttles: 1, events: 1, failed: ['sessions'] });
      expect(await count('auth_sessions')).toBe(1);
      expect(await failures()).toBe(1);
    } finally {
      await db.execute(sql`DROP TRIGGER s1a3_fail ON auth_sessions`);
      await db.execute(sql`DROP FUNCTION s1a3_fail_delete()`);
    }
    expect(await run()).toEqual({ reclaim: 0, sessions: 1, throttles: 0, events: 0, failed: [] });
    expect(await failures()).toBe(0);
  });

  it('审查 P2-1：第一批已提交、第二批才失败，报告保留已提交的 2 条，仍记 failed 并上报', async () => {
    const { db } = testDb();
    await reset();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = (await newUser(db)).id;
    for (let i = 0; i < 5; i++) await insertSession(db, user, { lastSeenAt: at(-DAY), expiresAt: at(-HOUR) });
    // 序列不随事务回滚：第一批删 2 行用掉 1、2，第二批第一行取到 3 时抛错
    await db.execute(sql`CREATE SEQUENCE s1a3_batch_seq`);
    await db.execute(sql`CREATE FUNCTION s1a3_fail_second() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF nextval('s1a3_batch_seq') > 2 THEN RAISE EXCEPTION 's1a3 second batch'; END IF; RETURN OLD; END $$`);
    await db.execute(sql`CREATE TRIGGER s1a3_fail_second BEFORE DELETE ON auth_sessions
      FOR EACH ROW EXECUTE FUNCTION s1a3_fail_second()`);
    try {
      const broken = await run({ batchSize: 2 });
      expect(broken).toEqual({ reclaim: 0, sessions: 2, throttles: 0, events: 0, failed: ['sessions'] });
      expect(await count('auth_sessions')).toBe(3);
      expect(await failures()).toBe(1);
    } finally {
      await db.execute(sql`DROP TRIGGER s1a3_fail_second ON auth_sessions`);
      await db.execute(sql`DROP FUNCTION s1a3_fail_second()`);
      await db.execute(sql`DROP SEQUENCE s1a3_batch_seq`);
    }
    expect(await run({ batchSize: 2 })).toEqual({ reclaim: 0, sessions: 3, throttles: 0, events: 0, failed: [] });
    expect(await failures()).toBe(0);
  });
});

describe('AC-AUTH-S1a3-08 reclaim 是否续批按同一批的实际回收数（审查 P2-2）', () => {
  it('回收过程中新到期的预留被同一批删掉：本批实际 2 条，批满继续下一批，报告 reclaim=2', async () => {
    const { db } = testDb();
    await reset();
    await throttle(at(-HOUR), at(-MINUTE));
    // 模拟“预选之后、回收之前另一事务让一条预留到期”：到期锁被解锁时插入一条已到期预留，
    // 同一批随后的预留删除会把它删掉，本批实际回收 = 1 锁 + 1 预留。
    await db.execute(sql`CREATE FUNCTION s1a3_late_lease() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO auth_attempt_leases (id, ip_key, account_key, account_ip_key, window_started_at, expires_at)
        VALUES (gen_random_uuid(), decode('00', 'hex'), decode('01', 'hex'), decode('02', 'hex'),
          NEW.updated_at - interval '10 minutes', NEW.updated_at - interval '1 second');
        RETURN NULL;
      END $$`);
    await db.execute(sql`CREATE TRIGGER s1a3_late_lease AFTER UPDATE ON auth_login_throttles FOR EACH ROW
      WHEN (OLD.locked_until IS NOT NULL AND NEW.locked_until IS NULL) EXECUTE FUNCTION s1a3_late_lease()`);
    try {
      expect(await run({ batchSize: 2 })).toEqual({ reclaim: 2, sessions: 0, throttles: 1, events: 0, failed: [] });
      expect(await count('auth_attempt_leases')).toBe(0);
      expect(await count('auth_login_throttles')).toBe(0);
      const unlocked = await query<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM auth_security_events WHERE kind = 'unlocked'`,
      );
      expect(unlocked[0]!.n).toBe(1);
    } finally {
      await db.execute(sql`DROP TRIGGER s1a3_late_lease ON auth_login_throttles`);
      await db.execute(sql`DROP FUNCTION s1a3_late_lease()`);
    }
  });
});

describe('AC-AUTH-S1a3-06 auth_purge_expired 受限函数（DEC-1434③）', () => {
  it('SECURITY DEFINER、固定 search_path、参数只有步骤名 / 批量 / 时间，函数体无动态 SQL', async () => {
    const [fn] = await query<{ definer: boolean; config: string[] | null; args: string; dynamic: boolean }>(
      sql`SELECT p.prosecdef AS definer, p.proconfig AS config, pg_get_function_identity_arguments(p.oid) AS args,
          p.prosrc ~* '\\mexecute\\M' AS dynamic
        FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'auth_purge_expired'`,
    );
    expect(fn).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      args: 'p_step text, p_batch integer, p_now timestamp with time zone',
      dynamic: false,
    });
  });

  it('PUBLIC 与 app_user 无 EXECUTE，只有 app_platform 可执行', async () => {
    const { db } = testDb();
    const [acl] = await query<{ pub: boolean; app_user: boolean; platform: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS pub,
          has_function_privilege('app_user', p.oid, 'EXECUTE') AS app_user,
          has_function_privilege('app_platform', p.oid, 'EXECUTE') AS platform
        FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'auth_purge_expired'`,
    );
    expect(acl).toEqual({ pub: false, app_user: false, platform: true });
    const tenant = await newTenant(db);
    const call = sql`SELECT auth_purge_expired('events', 1, ${iso(NOW)}::timestamptz)`;
    expect(await withTenant(db, tenant.id, (tx) => tx.execute(call)).catch(pgErrorCode)).toBe('42501');
    expect(await withPlatform(db, (tx) => tx.execute(call)).then(() => 'ok', pgErrorCode)).toBe('ok');
  });

  it('忽略属主后，直接 EXECUTE 授权集合恰为 app_platform（审查 P3）', async () => {
    const grantees = await query<{ grantee: string }>(
      sql`SELECT COALESCE(r.rolname, 'PUBLIC') AS grantee
        FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee
        WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'auth_purge_expired'
          AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner`,
    );
    expect(grantees.map((g) => g.grantee).sort()).toEqual(['app_platform']);
  });

  it('不认识的步骤（含拼接片段）抛错；批量为空或 ≤0 返回 0、不删任何行', async () => {
    const { db } = testDb();
    await reset();
    await event(at(-200 * DAY));
    const purge = (step: string, batch: number | null) =>
      withPlatform(db, (tx) =>
        tx.execute(sql`SELECT auth_purge_expired(${step}, ${batch}::int, ${iso(NOW)}::timestamptz) AS n`),
      ).then((r) => rowsOf<{ n: number }>(r)[0]!.n);
    expect(await purge('auth_security_events', 10).catch(pgErrorCode)).toBe('22023');
    expect(await purge("events' OR true --", 10).catch(pgErrorCode)).toBe('22023');
    expect(await purge('events', 0)).toBe(0);
    expect(await purge('events', -1)).toBe(0);
    expect(await purge('events', null)).toBe(0);
    expect(await count('auth_security_events')).toBe(1);
  });
});

describe('AC-AUTH-S1a3-07 调度', () => {
  it('间隔小于 1000 毫秒抛 RangeError', () => {
    expect(() => startAuthMaintenanceScheduler(testDb().db, { intervalMs: 999 })).toThrow(RangeError);
  });

  it('启动即跑一轮，stop() 等本轮跑完才返回', async () => {
    await reset();
    await event(at(-200 * DAY));
    const scheduler = startAuthMaintenanceScheduler(testDb().db, { intervalMs: 3_600_000, clock: () => NOW });
    await scheduler.stop();
    expect(await count('auth_security_events')).toBe(0);
  });
});
