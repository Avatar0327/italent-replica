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

// PGlite 没有后端会话，造不出两条连接之间的行锁等待；由 PG16 跑
describe.runIf(Boolean(process.env.TEST_DATABASE_URL))('AC-DEP-jia5c2 / 真锁等待（PG16）', () => {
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
    const app = appWith({ token: TOKEN });
    try {
      let waiting: Promise<unknown> | undefined;
      const during = await holder.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT v FROM jia5c2_lock_probe WHERE id = 1 FOR UPDATE`);
        // drizzle 的 execute 是惰性的，调 then 才真正发出；不等它完成（它要等 A 释放）
        waiting = waiter.db.execute(sql`UPDATE jia5c2_lock_probe SET v = v + 1 WHERE id = 1`).then(() => 'done');
        // 等 B 真正进入等锁状态再取指标（同步点，不是重试过测）
        for (let i = 0; i < 100; i++) {
          const { body } = await metricsOf(app);
          if (body.locks!.waitingSessions >= 1) return body;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('B 未进入等锁状态');
      });
      await waiting;
      expect(during.locks!.waitingSessions).toBeGreaterThanOrEqual(1);
      expect(during.locks!.maxWaitSeconds).toBeGreaterThan(0);
      const after = await metricsOf(app);
      expect(after.body.locks).toEqual({ waitingSessions: 0, maxWaitSeconds: 0 });
    } finally {
      await Promise.all([holder.close(), waiter.close()]);
    }
  });
});
