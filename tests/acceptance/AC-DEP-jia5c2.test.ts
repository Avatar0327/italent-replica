/**
 * AC-DEP-jia5c2（甲-5c2，DEC-1425②）：DB 指标端点 GET /ops/metrics/db 在 c1 连接池之上追加锁等待与磁盘。
 * 只返回计数 / 秒数 / 字节数，不含 SQL、pid、对象名、路径、连接串；鉴权沿用 c1 的运维令牌（不改）。
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, type ErrorBody } from '@italent/api';
import { createPgDb, sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterAll, describe, expect, it } from 'vitest';

const testDb = useTestDb();
const PATH = '/ops/metrics/db';
// 合成令牌（非真实凭据），长度满足最小 32 位要求
const TOKEN = 'ops-metrics-token-for-tests-jia5c2-0123456789';
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
// 测试自建的临时目录（系统临时目录下），用完删除
const volumeDir = mkdtempSync(join(tmpdir(), 'jia5c2-volume-'));
const missingDir = join(volumeDir, `missing-${randomUUID()}`);
afterAll(() => rmSync(volumeDir, { recursive: true, force: true }));

type Metrics = {
  locks?: { waitingSessions: number; maxWaitSeconds: number };
  disk?: { database: { sizeBytes: number }; volume?: { totalBytes: number; availableBytes: number } };
};

function appWith(opsMetrics: { token?: string; diskPath?: string }, db = testDb().db) {
  return createApp({ db, opsMetrics });
}

async function metricsOf(app: ReturnType<typeof createApp>) {
  const res = await app.request(PATH, { headers: bearer(TOKEN) });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Metrics };
}

describe('AC-DEP-jia5c2 / 锁等待与磁盘分组', () => {
  it('正确令牌、未配卷路径：含 locks 与 disk.database.sizeBytes（非负数），没有卷子项', async () => {
    const { status, body } = await metricsOf(appWith({ token: TOKEN }));
    expect(status).toBe(200);
    expect(Object.keys(body.locks ?? {}).sort()).toEqual(['maxWaitSeconds', 'waitingSessions']);
    expect(body.locks!.waitingSessions).toBeGreaterThanOrEqual(0);
    expect(body.locks!.maxWaitSeconds).toBeGreaterThanOrEqual(0);
    expect(typeof body.disk?.database.sizeBytes).toBe('number');
    expect(body.disk!.database.sizeBytes).toBeGreaterThanOrEqual(0);
    expect(Object.keys(body.disk!)).toEqual(['database']);
  });

  it('配置卷路径（测试临时目录）：卷总量 ≥ 可用 > 0，响应不回显路径', async () => {
    const { status, text, body } = await metricsOf(appWith({ token: TOKEN, diskPath: volumeDir }));
    expect(status).toBe(200);
    const volume = body.disk!.volume!;
    expect(Object.keys(volume).sort()).toEqual(['availableBytes', 'totalBytes']);
    expect(volume.availableBytes).toBeGreaterThan(0);
    expect(volume.totalBytes).toBeGreaterThanOrEqual(volume.availableBytes);
    expect(text).not.toContain(volumeDir);
  });

  it('配置了不存在的卷路径：503 指标不可用，响应不回显路径', async () => {
    const res = await appWith({ token: TOKEN, diskPath: missingDir }).request(PATH, { headers: bearer(TOKEN) });
    expect(res.status).toBe(503);
    const text = await res.text();
    expect((JSON.parse(text) as ErrorBody).error.code).toBe('SERVICE_UNAVAILABLE');
    expect(text).not.toContain(volumeDir);
    expect(text).not.toContain('missing-');
  });

  it('响应全文不含 SQL 文本、路径、连接串、令牌', async () => {
    const { text } = await metricsOf(appWith({ token: TOKEN, diskPath: volumeDir }));
    for (const leak of ['SELECT', 'pg_stat_activity', 'pg_locks', 'pg_database_size', 'postgres://', TOKEN]) {
      expect(text, leak).not.toContain(leak);
    }
    expect(text).not.toContain(volumeDir);
    expect(text).not.toMatch(/"(pid|query|relation|datname|usename|client_addr|path)"/);
  });
});

describe('AC-DEP-jia5c2 / 鉴权不变', () => {
  it.each([
    ['无令牌', {}],
    ['错令牌', bearer(`${TOKEN}x`)],
  ] as Array<[string, Record<string, string>]>)('%s → 401，响应体不含 locks / disk', async (_name, headers) => {
    const app = appWith({ token: TOKEN, diskPath: volumeDir });
    const res = await app.request(PATH, { headers });
    expect(res.status).toBe(401);
    const body = (await res.json()) as ErrorBody & Metrics;
    expect(body.error.code).toBe('UNAUTHENTICATED');
    expect(body.locks).toBeUndefined();
    expect(body.disk).toBeUndefined();
  });
});

describe('AC-DEP-jia5c2 / 装配与配置项', () => {
  const read = (rel: string) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

  it('卷路径是普通环境变量 OPS_METRICS_DISK_PATH：.env.example 有空值键，server.ts 不经 secretEnv 读取', () => {
    expect(read('.env.example')).toMatch(/^OPS_METRICS_DISK_PATH=$/m);
    const server = read('apps/api/src/server.ts');
    expect(server).toContain('process.env.OPS_METRICS_DISK_PATH');
    expect(server).not.toContain("secretEnv('OPS_METRICS_DISK_PATH')");
  });
});

// 第 2 轮 P2：会话 B 刚拿到第一把锁又等第二把时，pg_locks 里的等待起点可能晚于指标查询先读的时钟。
// 用同一会话里的临时视图遮住两个系统视图（临时模式先于 pg_catalog 解析），模拟这种采样顺序；PGlite 与 PG16 都跑
describe('AC-DEP-jia5c2-r2 / 最长等锁秒数不为负', () => {
  async function singleSession() {
    if (!process.env.TEST_DATABASE_URL) return { db: testDb().db, close: async () => undefined };
    const [{ name }] = (await testDb().db.execute(sql`SELECT current_database() AS name`)) as unknown as [
      { name: string },
    ];
    const url = new URL(process.env.TEST_DATABASE_URL);
    url.pathname = `/${name}`;
    return createPgDb(url.toString(), { max: 1, applicationName: `jia5c2-sim-${randomUUID()}` });
  }

  it.each([
    // 等待起点在读到之前 20ms 才开始（读 pg_locks 时才取时钟）
    ['等待起点晚于先读的时钟', sql.raw(`(SELECT clock_timestamp() FROM pg_sleep(0.02))`)],
    // 起点比当前时钟还晚（时钟偏差兜底）
    ['等待起点在未来', sql.raw(`(SELECT clock_timestamp() + interval '1 second')`)],
  ])('%s：maxWaitSeconds ≥ 0，等锁会话数照常为 1', async (_name, waitstart) => {
    const session = await singleSession();
    try {
      await session.db.execute(sql`CREATE TEMP VIEW pg_stat_activity AS
        SELECT 4242 AS pid, current_database()::name AS datname, current_user::name AS usename,
               'active'::text AS state, 'sim'::text AS application_name, 'Lock'::text AS wait_event_type,
               now() AS query_start`);
      await session.db.execute(sql`CREATE TEMP VIEW pg_locks AS
        SELECT 4242 AS pid, false AS granted, ${waitstart} AS waitstart`);
      const { status, body } = await metricsOf(appWith({ token: TOKEN }, session.db));
      expect(status).toBe(200);
      expect(body.locks!.waitingSessions).toBe(1);
      expect(body.locks!.maxWaitSeconds).toBeGreaterThanOrEqual(0);
    } finally {
      await session.db.execute(sql`DROP VIEW IF EXISTS pg_temp.pg_stat_activity, pg_temp.pg_locks`);
      await session.close();
    }
  });
});

// PGlite 没有后端会话，造不出两条连接之间的行锁等待；由 PG16 跑
describe.runIf(Boolean(process.env.TEST_DATABASE_URL))('AC-DEP-jia5c2 / 真锁等待（PG16）', () => {
  const pidOf = async (db: ReturnType<typeof createPgDb>['db']) =>
    ((await db.execute(sql`SELECT pg_backend_pid() AS pid`)) as unknown as [{ pid: number }])[0].pid;
  // 同步点：按 PID 独立确认会话已进入指定等待类型，再取指标（不是重试过测）
  async function untilWaiting(pid: number, type: string) {
    for (let i = 0; i < 250; i++) {
      const rows = (await testDb().db.execute(
        sql`SELECT wait_event_type AS t FROM pg_stat_activity WHERE pid = ${pid}`,
      )) as unknown as Array<{ t: string | null }>;
      if (rows[0]?.t === type) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`会话未进入 ${type} 等待`);
  }

  it('A 持行锁、B 等同一行：等锁会话数 ≥ 1、最长等锁秒数 > 0；释放后归 0', async () => {
    const [{ name }] = (await testDb().db.execute(sql`SELECT current_database() AS name`)) as unknown as [
      { name: string },
    ];
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.pathname = `/${name}`;
    await testDb().db.execute(sql`CREATE TABLE jia5c2_lock_probe (id int PRIMARY KEY, v int NOT NULL)`);
    await testDb().db.execute(sql`INSERT INTO jia5c2_lock_probe VALUES (1, 0)`);
    const holder = createPgDb(url.toString(), { max: 1, applicationName: `jia5c2-a-${randomUUID()}` });
    const waiter = createPgDb(url.toString(), { max: 1, applicationName: `jia5c2-b-${randomUUID()}` });
    // C 处于非 Lock 等待（pg_sleep → Timeout），作负例：不得计入等锁
    const sleeper = createPgDb(url.toString(), { max: 1, applicationName: `jia5c2-c-${randomUUID()}` });
    const app = appWith({ token: TOKEN });
    // 发出即接管拒绝：SQL 提前失败时落到下面的断言，不留未处理拒绝
    const settle = (query: PromiseLike<unknown>) =>
      Promise.resolve(query).then(
        () => 'done',
        (error: unknown) => error,
      );
    try {
      const [waiterPid, sleeperPid] = [await pidOf(waiter.db), await pidOf(sleeper.db)];
      let waiting: Promise<unknown> | undefined;
      let sleeping: Promise<unknown> | undefined;
      const during = await holder.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT v FROM jia5c2_lock_probe WHERE id = 1 FOR UPDATE`);
        // drizzle 的 execute 是惰性的，调 then 才真正发出；不等它完成（它要等 A 释放）
        waiting = settle(waiter.db.execute(sql`UPDATE jia5c2_lock_probe SET v = v + 1 WHERE id = 1`));
        sleeping = settle(sleeper.db.execute(sql`SELECT pg_sleep(2)`));
        await untilWaiting(waiterPid, 'Lock');
        await untilWaiting(sleeperPid, 'Timeout');
        return (await metricsOf(app)).body;
      });
      expect(await waiting).toBe('done');
      expect(await sleeping).toBe('done');
      expect(during.locks!.waitingSessions).toBeGreaterThanOrEqual(1);
      expect(during.locks!.waitingSessions).toBe(1); // 只有 B；C 的 Timeout 等待不算
      expect(during.locks!.maxWaitSeconds).toBeGreaterThan(0);
      const after = await metricsOf(app);
      expect(after.body.locks).toEqual({ waitingSessions: 0, maxWaitSeconds: 0 });
    } finally {
      await Promise.all([holder.close(), waiter.close(), sleeper.close()]);
    }
  });
});
