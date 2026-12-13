/**
 * AC-DEP-jia5c（甲-5c1，DEC-1259）：DB 指标只读端点 GET /ops/metrics/db——运维令牌鉴权 + 连接池指标。
 * 令牌与租户身份互不相通：不认租户成员、不读租户数据；没配令牌一律 401（fail-closed）。
 */
import { randomUUID } from 'node:crypto';
import { createApp, type ErrorBody } from '@italent/api';
import { createPgDb, sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';

const testDb = useTestDb();
const PATH = '/ops/metrics/db';
// 合成令牌（非真实凭据），长度满足最小 32 位要求
const TOKEN = 'ops-metrics-token-for-tests-0123456789';
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

function appWith(opsMetrics?: { token?: string; poolMax?: number; poolApplicationName?: string }) {
  return createApp({ db: testDb().db, ...(opsMetrics ? { opsMetrics } : {}) });
}

describe('AC-DEP-jia5c1 / 运维令牌鉴权（负例）', () => {
  const denied: Array<[string, Record<string, string>]> = [
    ['无令牌', {}],
    ['错令牌', bearer(`${TOKEN}x`)],
    ['同长度错令牌', bearer(TOKEN.replace(/.$/, 'X'))],
    ['空令牌', { authorization: 'Bearer ' }],
    ['非 Bearer 方案', { authorization: `Basic ${TOKEN}` }],
    ['令牌放在别的请求头', { 'x-ops-token': TOKEN }],
  ];
  it.each(denied)('已配置令牌：%s → 401 UNAUTHENTICATED，响应不含指标', async (_name, headers) => {
    const res = await appWith({ token: TOKEN }).request(PATH, { headers });
    expect(res.status).toBe(401);
    const body = (await res.json()) as ErrorBody & { pool?: unknown };
    expect(body.error.code).toBe('UNAUTHENTICATED');
    expect(body.pool).toBeUndefined();
  });

  it('未配置令牌 / 令牌过短：任何请求头都 401（fail-closed，不存在“无令牌放行”）', async () => {
    for (const config of [undefined, { token: '' }, { token: 'short' }]) {
      const token = config?.token ?? '';
      const res = await appWith(config).request(PATH, { headers: bearer(token || 'anything') });
      expect(res.status).toBe(401);
    }
  });

  it('租户成员身份不能代替运维令牌', async () => {
    const res = await appWith({ token: TOKEN }).request(PATH, { headers: { 'x-tenant-id': 'any' } });
    expect(res.status).toBe(401);
  });
});

describe('AC-DEP-jia5c1 / 连接池指标', () => {
  it('正确令牌 → 200，只含数值指标，不回显令牌，禁止缓存', async () => {
    const res = await appWith({ token: TOKEN, poolMax: 7 }).request(PATH, { headers: bearer(TOKEN) });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).not.toContain(TOKEN);
    const { pool, database } = JSON.parse(text) as Record<string, Record<string, number | undefined>>;
    // 没有本进程 application_name 时不报本进程占用，只报上限（不拿同库聚合冒充本进程）
    expect(pool).toEqual({ max: 7 });
    for (const key of ['sessions', 'active', 'idle', 'idleInTransaction', 'serverMaxConnections']) {
      expect(typeof database![key], key).toBe('number');
    }
    // 真 PG 上本次请求自己占着一条连接；PGlite 没有后端会话，pg_stat_activity 恒为空，只校验形状
    if (process.env.TEST_DATABASE_URL) {
      expect(database!.sessions!).toBeGreaterThanOrEqual(1);
      expect(database!.active!).toBeGreaterThanOrEqual(1);
    }
  });

  it('只读：写方法没有注册（带合法 JSON 头的 POST → 404，不是被 415 挡掉）', async () => {
    const headers = { ...bearer(TOKEN), 'content-type': 'application/json' };
    const res = await appWith({ token: TOKEN }).request(PATH, { method: 'POST', headers, body: '{}' });
    expect(res.status).toBe(404);
  });
});

describe('AC-DEP-jia5c1-r2 / 进程专属连接名（本进程池的识别依据）', () => {
  const URL = 'postgres://u:p@localhost:1/none';
  it('perProcessName：前缀不变、每个池后缀不同、不超过 63 字节；不开启则原样', async () => {
    const base = 'italent-api:v'.padEnd(80, 'x');
    const [a, b] = [1, 2].map(() => createPgDb(URL, { applicationName: base, perProcessName: true }));
    const plain = createPgDb(URL, { applicationName: 'italent-api:dev' });
    try {
      expect(a!.applicationName).not.toBe(b!.applicationName);
      expect(a!.applicationName!.startsWith('italent-api:v')).toBe(true);
      expect(Buffer.byteLength(a!.applicationName!)).toBeLessThanOrEqual(63);
      expect(plain.applicationName).toBe('italent-api:dev');
    } finally {
      await Promise.all([a!.close(), b!.close(), plain.close()]);
    }
  });
});

// PGlite 没有后端会话，只有真 PG 才能造出“两个同库同角色的独立连接池”
describe.runIf(Boolean(process.env.TEST_DATABASE_URL))('AC-DEP-jia5c1-r2 / 本进程池与同库聚合分组（真 PG）', () => {
  type Metrics = { pool: Record<string, number>; database?: Record<string, number> };
  const metricsOf = async (app: ReturnType<typeof createApp>) => {
    const res = await app.request(PATH, { headers: bearer(TOKEN) });
    expect(res.status).toBe(200);
    return (await res.json()) as Metrics;
  };

  it('同库同角色的另一个池增加连接，不改变本进程池占用；只出现在同库聚合分组', async () => {
    const [{ name }] = (await testDb().db.execute(sql`SELECT current_database() AS name`)) as unknown as [
      { name: string },
    ];
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.pathname = `/${name}`;
    const nameA = `italent-api:jia5c-a-${randomUUID()}`;
    const poolA = createPgDb(url.toString(), { max: 10, applicationName: nameA });
    const poolB = createPgDb(url.toString(), { max: 10, applicationName: `italent-api:jia5c-b-${randomUUID()}` });
    try {
      const appA = createApp({
        db: poolA.db,
        opsMetrics: { token: TOKEN, poolMax: 10, poolApplicationName: nameA },
      });
      const before = await metricsOf(appA);
      // B 并发占满 5 条连接后保持空闲
      await Promise.all(Array.from({ length: 5 }, () => poolB.db.execute(sql`SELECT pg_sleep(0.3)`)));
      const after = await metricsOf(appA);
      expect(before.pool.sessions).toBe(1);
      expect(after.pool).toEqual(before.pool);
      expect(after.database!.sessions).toBeGreaterThanOrEqual(before.database!.sessions! + 5);
    } finally {
      await Promise.all([poolA.close(), poolB.close()]);
    }
  });
});
