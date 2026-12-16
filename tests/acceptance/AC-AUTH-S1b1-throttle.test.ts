import {
  authAttemptLeases,
  authLoginThrottles,
  authPasswordCredentials,
  sql,
  withPlatform,
  type Db,
} from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { createLoginThrottle } from '../../apps/api/src/modules/auth/login-throttle.js';
import { acquireLoginSlot } from '../../apps/api/src/modules/survey360/login-gate.js';
import { member, newTenant, newUser, rowsOf } from './support/auth-s1a.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const windowMs = 900_000;
const base = Date.UTC(2026, 0, 1);
const busy = { status: 503, code: 'SERVICE_UNAVAILABLE', details: { reason: 'LOGIN_BUSY' }, retryAfter: 1 };
const rate = (retryAfter: number) => ({ status: 429, code: 'REQUEST_RATE_LIMITED', retryAfter });
const locked = (until: number, retryAfter: number) => ({
  status: 429,
  code: 'AUTH_LOCKED',
  retryAfter,
  details: { unlockAt: new Date(until).toISOString() },
});

function fixture(db: Db, limits = {}, requestTimeoutMs = 30_000, concurrency?: number) {
  let now = base + 2000;
  const throttle = createLoginThrottle(db, {
    key: Buffer.alloc(32, 123),
    limits,
    now: () => now,
    requestTimeoutMs,
    concurrency,
  });
  const input = { loginName: `auth-${uniqueSuffix()}@example.com`, ipBucket: `bucket-${uniqueSuffix()}` };
  const kdf = vi.fn();
  const attempt = (outcome: 'success' | 'failure', target = input) =>
    throttle.run(target, async ({ settle }) => {
      kdf();
      return withPlatform(db, (tx) => settle(tx, outcome));
    });
  return { throttle, input, attempt, kdf, setTime: (next: number) => (now = next) };
}

function signal() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => (open = resolve));
  return { open, ready };
}

function counts(db: Db) {
  return db.select().from(authLoginThrottles);
}

async function events(db: Db, from = base) {
  return rowsOf<{ kind: string }>(
    await db.execute(
      sql`SELECT kind FROM auth_security_events WHERE occurred_at >= ${new Date(from).toISOString()}::timestamptz
          ORDER BY occurred_at, kind`,
    ),
  ).map(({ kind }) => kind);
}

type Lock = { scope: string; key: string };
const byLock = (a: Lock, b: Lock) => `${a.scope}:${a.key}`.localeCompare(`${b.scope}:${b.key}`);

/** 当前全部 locked 事件及处于锁定中的桶；事件的 account_key 就是被锁桶的键（0271 落定函数）。 */
async function lockState(db: Db) {
  const events = rowsOf<Lock>(
    await db.execute(sql`SELECT detail->>'scope' AS scope, encode(account_key, 'hex') AS key
      FROM auth_security_events WHERE kind = 'locked'`),
  );
  const buckets = rowsOf<Lock>(
    await db.execute(sql`SELECT scope, encode(key, 'hex') AS key FROM auth_login_throttles
      WHERE locked_until IS NOT NULL`),
  );
  return { events, buckets };
}

/** 自 before 之后新增的 locked 事件与新锁定的桶；两者一一对应才说明每个桶恰好一条事件。 */
async function newLocks(db: Db, before: Awaited<ReturnType<typeof lockState>>) {
  const after = await lockState(db);
  const fresh = (rows: Lock[], old: Lock[]) =>
    rows.filter((row) => !old.some((o) => o.scope === row.scope && o.key === row.key)).sort(byLock);
  return { events: fresh(after.events, before.events), buckets: fresh(after.buckets, before.buckets) };
}

describe('AC-AUTH-S1b1 服务层', () => {
  it('S1-04：真实与未知账号第六次同形锁定、KDF 零次、到期只解锁一次', async () => {
    const { db } = testDb();
    const user = await newUser(db);
    await member(db, (await newTenant(db)).id, user.id);
    await db
      .insert(authPasswordCredentials)
      .values({ userId: user.id, digest: 'synthetic-digest', pepperVersion: 'test' });
    const lockBefore = await lockState(db);
    const known = fixture(db);
    const unknown = fixture(db);
    const target = { ...known.input, loginName: ` ${user.email!.toUpperCase()} ` };
    const probe = (world: ReturnType<typeof fixture>, input: typeof target) =>
      world.throttle.run(input, ({ snapshot }) => Promise.resolve(snapshot));
    expect(await probe(known, target)).toMatchObject({
      userId: user.id,
      credentialEpoch: '0',
      digest: 'synthetic-digest',
      pepperVersion: 'test',
      hasUsableTenant: true,
      activeOperator: false,
    });
    expect(await probe(unknown, unknown.input)).toMatchObject({
      userId: null,
      credentialEpoch: null,
      digest: null,
      hasUsableTenant: false,
      activeOperator: false,
    });
    for (let index = 0; index < 5; index += 1) {
      expect(await known.attempt('failure', target)).toBe(true);
      expect(await unknown.attempt('failure')).toBe(true);
    }
    expect(await known.attempt('success', { ...target, loginName: user.email! })).toEqual(locked(base + 902_000, 900));
    expect(await unknown.attempt('success')).toEqual(locked(base + 902_000, 900));
    expect(known.kdf).toHaveBeenCalledTimes(5);
    expect(unknown.kdf).toHaveBeenCalledTimes(5);
    const locks = await newLocks(db, lockBefore);
    expect(locks.events.map(({ scope }) => scope)).toEqual(['account_ip', 'account_ip']);
    expect(locks.events).toEqual(locks.buckets);
    known.setTime(base + 902_000);
    expect(await known.attempt('success', target)).toBe(true);
    expect(await known.attempt('success', target)).toBe(true);
    expect(await events(db, base + 902_000)).toEqual(['unlocked']);
  });

  it('S1-04：成功清本人两类桶，但共享 IP 失败保留', async () => {
    const { db } = testDb();
    const world = fixture(db, { ip_failure: 2, account: 2, account_ip: 2 });
    expect(await world.attempt('failure')).toBe(true);
    expect(await world.attempt('success')).toBe(true);
    expect(await world.attempt('failure')).toBe(true);
    expect(await world.attempt('success')).toEqual(rate(898));
    expect(await world.attempt('success', { ...world.input, ipBucket: `${world.input.ipBucket}-other` })).toBe(true);
  });

  it('S1-04：有界清理只为到期锁补记一次解锁', async () => {
    const { db } = testDb();
    const world = fixture(db, { account_ip: 1 });
    world.setTime(base - windowMs + 2000);
    expect(await world.attempt('failure')).toBe(true);
    world.setTime(base + 2001);
    const before = await events(db, base + 2001);
    await world.throttle.reclaim(1);
    await world.throttle.reclaim(1);
    expect(await events(db, base + 2001)).toEqual(['unlocked', ...before]);
    expect(await world.attempt('success')).toBe(true);
    expect(await events(db, base + 2001)).toEqual(['unlocked', ...before]);
  });

  it('S1-05：账号全局跨 IP；共享 IP 失败和请求桶只限频、固定窗恢复', async () => {
    const { db } = testDb();
    const lockBefore = await lockState(db);
    const account = fixture(db, { account: 2 });
    expect(await account.attempt('failure')).toBe(true);
    expect(await account.attempt('failure', { ...account.input, ipBucket: `${account.input.ipBucket}-second` })).toBe(
      true,
    );
    expect(await account.attempt('success', { ...account.input, ipBucket: `${account.input.ipBucket}-third` })).toEqual(
      locked(base + 902_000, 900),
    );
    const locks = await newLocks(db, lockBefore);
    expect(locks.events.map(({ scope }) => scope)).toEqual(['account']);
    expect(locks.events).toEqual(locks.buckets);
    const failure = fixture(db, { ip_failure: 1 });
    expect(await failure.attempt('failure')).toBe(true);
    expect(await failure.attempt('success', { ...failure.input, loginName: 'different@example.com' })).toEqual(
      rate(898),
    );
    failure.setTime(base + windowMs);
    expect(await failure.attempt('success')).toBe(true);
    const request = fixture(db, { ip_request: 1 });
    expect(await request.attempt('success')).toBe(true);
    expect(await request.attempt('success')).toEqual(rate(898));
    request.setTime(base + windowMs);
    expect(await request.attempt('success')).toBe(true);
  });
});

describe('AC-AUTH-S1b1 租约与并发闸（PGlite 与真 PG 均跑）', () => {
  it('S1-06：中断立即归还，异常与重复落定均不补计或提交业务写', async () => {
    const { db } = testDb();
    const world = fixture(db, { account_ip: 1 });
    await expect(
      world.throttle.run(world.input, async () => {
        throw new Error('interrupted');
      }),
    ).rejects.toThrow('interrupted');
    expect(
      await world.throttle.run(world.input, ({ settle }) =>
        withPlatform(db, async (tx) => {
          expect(await settle(tx, 'success')).toBe(true);
          return settle(tx, 'failure');
        }),
      ),
    ).toEqual(busy);
    expect(await world.attempt('success')).toBe(true);
  });

  it('S1-06：到期与跨窗旧租约不占名额；迟到及回收后 T2 不补计、不提交业务写', async () => {
    const { db } = testDb();
    const sentinel = await newUser(db);
    for (const scenario of ['expired', 'reclaimed', 'rollover', 'deleted'] as const) {
      const world = fixture(db, { account_ip: 1 }, 2000);
      if (scenario === 'rollover') world.setTime(base + windowMs - 1000);
      const started = signal();
      const resume = signal();
      const pending = world.throttle.run(world.input, async ({ settle }) => {
        started.open();
        await resume.ready;
        return withPlatform(db, async (tx) => {
          const result = await settle(tx, 'failure');
          if (result === true) {
            await tx.execute(sql`UPDATE users SET display_name = ${scenario} WHERE id = ${sentinel.id}::uuid`);
          }
          return result;
        });
      });
      try {
        await started.ready;
        if (scenario !== 'deleted') world.setTime(scenario === 'rollover' ? base + windowMs : base + 4000);
        if (scenario === 'reclaimed') {
          await world.throttle.reclaim(10);
          expect(await db.select().from(authAttemptLeases)).toEqual([]);
        }
        if (scenario === 'deleted') await db.delete(authAttemptLeases);
        expect(await world.attempt('success')).toBe(true);
      } finally {
        resume.open();
        expect(await pending).toEqual(busy);
      }
      expect(await world.attempt('success')).toBe(true);
    }
    const [persisted] = rowsOf<{ display_name: string }>(
      await db.execute(sql`SELECT display_name FROM users WHERE id = ${sentinel.id}::uuid`),
    );
    expect(persisted?.display_name).toBe(sentinel.displayName);
  });

  it('S1-06：B-01 并发闸满返回 503、计数不动、与 360 独立', async () => {
    const { db } = testDb();
    const world = fixture(db);
    const surveySlots = [
      acquireLoginSlot('one'),
      acquireLoginSlot('one'),
      acquireLoginSlot('two'),
      acquireLoginSlot('two'),
    ];
    expect(surveySlots.every(Boolean)).toBe(true);
    const started = Array.from({ length: 4 }, signal);
    const resume = signal();
    const pending = started.map((gate) =>
      world.throttle.run(world.input, async () => {
        gate.open();
        await resume.ready;
        return 'interrupted';
      }),
    );
    try {
      await Promise.all(started.map((gate) => gate.ready));
      const before = await counts(db);
      const another = fixture(db);
      expect(await another.attempt('success')).toEqual(busy);
      expect(another.kdf).not.toHaveBeenCalled();
      expect(await counts(db)).toEqual(before);
      surveySlots.forEach((release) => release?.());
      const survey = acquireLoginSlot('three');
      expect(survey).toBeTypeOf('function');
      survey?.();
    } finally {
      surveySlots.forEach((release) => release?.());
      resume.open();
      await Promise.allSettled(pending);
    }
    expect(await world.attempt('success')).toBe(true);
  });
});

describe.skipIf(testDbMode() !== 'pg')('AC-AUTH-S1b1 真 PostgreSQL 交错', () => {
  it('S1-06：10 路错密码同时发起，跨并发闸放行批次累计至多 5 次 KDF', async () => {
    const { db } = testDb();
    const world = fixture(db);
    const first = await Promise.all(Array.from({ length: 10 }, () => world.attempt('failure')));
    expect(first.filter((result) => result === true)).toHaveLength(4);
    const second = await Promise.all(first.filter((result) => result !== true).map(() => world.attempt('failure')));
    expect(second.filter((result) => result === true)).toHaveLength(1);
    expect(world.kdf).toHaveBeenCalledTimes(5);
    expect(await world.attempt('success')).toEqual(locked(base + 902_000, 900));
  });

  it('S1-06：三次失败后正误同时占位；暂满不锁，错误先落定到四，正确释放后重新准入', async () => {
    const { db } = testDb();
    const world = fixture(db);
    const before = await events(db);
    for (let index = 0; index < 3; index += 1) expect(await world.attempt('failure')).toBe(true);
    const correct = signal();
    const wrong = signal();
    const releaseCorrect = signal();
    const releaseWrong = signal();
    const hold = (
      outcome: 'success' | 'failure',
      started: ReturnType<typeof signal>,
      release: ReturnType<typeof signal>,
    ) =>
      world.throttle.run(world.input, async ({ settle }) => {
        started.open();
        await release.ready;
        return withPlatform(db, (tx) => settle(tx, outcome));
      });
    const pending = [hold('success', correct, releaseCorrect), hold('failure', wrong, releaseWrong)];
    try {
      await Promise.all([correct.ready, wrong.ready]);
      expect(await world.attempt('failure')).toEqual(rate(30));
      releaseWrong.open();
      expect(await pending[1]).toBe(true);
      expect(
        (await counts(db)).filter((row) => row.scope === 'account_ip' && row.confirmedFailures === 4),
      ).toHaveLength(1);
      expect(await events(db)).toEqual(before);
      expect(await world.attempt('failure')).toEqual(rate(30));
      releaseCorrect.open();
      expect(await pending[0]).toBe(true);
      expect(await world.attempt('failure')).toBe(true);
      expect(await events(db)).toEqual(before);
    } finally {
      releaseWrong.open();
      releaseCorrect.open();
      await Promise.allSettled(pending);
    }
  });

  it('S1-06：并发闸放宽到 10 后，10 路错密码同时在途：恰 5 路做 KDF，其余 5 路暂满 429、无 503，落定后恰一条锁定事件', async () => {
    const { db } = testDb();
    const lockBefore = await lockState(db);
    const world = fixture(db, {}, 30_000, 10);
    const decided = signal();
    let count = 0;
    const note = () => {
      count += 1;
      if (count === 10) decided.open();
    };
    // 准入的先停在“KDF”里，直到 10 路都有了结果：保证 5 个名额与 5 个暂满拒绝同时在途，不靠分批。
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        world.throttle
          .run(world.input, async ({ settle }) => {
            world.kdf();
            note();
            await decided.ready;
            return withPlatform(db, (tx) => settle(tx, 'failure'));
          })
          .then((result) => {
            if (result !== true) note();
            return result;
          }),
      ),
    );
    expect(results.filter((result) => result === true)).toHaveLength(5);
    expect(results.filter((result) => result !== true)).toEqual(Array.from({ length: 5 }, () => rate(30)));
    expect(world.kdf).toHaveBeenCalledTimes(5);
    const locks = await newLocks(db, lockBefore);
    expect(locks.events.map(({ scope }) => scope)).toEqual(['account_ip']);
    expect(locks.events).toEqual(locks.buckets);
    const settled = (await counts(db)).filter((row) => row.key.toString('hex') === locks.events[0]!.key);
    expect(settled.map((row) => [row.scope, row.confirmedFailures])).toEqual([['account_ip', 5]]);
    expect(await world.attempt('success')).toEqual(locked(base + 902_000, 900));
    expect(world.kdf).toHaveBeenCalledTimes(5);
  });
});
