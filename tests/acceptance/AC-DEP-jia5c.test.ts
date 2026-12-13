/**
 * AC-DEP-jia5c（甲-5c1，DEC-1259）：DB 指标只读端点 GET /ops/metrics/db——运维令牌鉴权 + 连接池指标。
 * 令牌与租户身份互不相通：不认租户成员、不读租户数据；没配令牌一律 401（fail-closed）。
 */
import { createApp, type ErrorBody } from '@italent/api';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';

const testDb = useTestDb();
const PATH = '/ops/metrics/db';
// 合成令牌（非真实凭据），长度满足最小 32 位要求
const TOKEN = 'ops-metrics-token-for-tests-0123456789';
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

function appWith(opsMetrics?: { token?: string; poolMax?: number }) {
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
    const { pool } = JSON.parse(text) as { pool: Record<string, number | undefined> };
    expect(pool.max).toBe(7);
    for (const key of ['sessions', 'active', 'idle', 'idleInTransaction', 'serverMaxConnections']) {
      expect(typeof pool[key], key).toBe('number');
    }
    // 真 PG 上本次请求自己占着一条连接；PGlite 没有后端会话，pg_stat_activity 恒为空，只校验形状
    if (process.env.TEST_DATABASE_URL) {
      expect(pool.sessions!).toBeGreaterThanOrEqual(1);
      expect(pool.active!).toBeGreaterThanOrEqual(1);
    }
  });

  it('只读：非 GET 方法不是指标端点', async () => {
    const res = await appWith({ token: TOKEN }).request(PATH, { method: 'POST', headers: bearer(TOKEN), body: '{}' });
    expect(res.status).not.toBe(200);
  });
});
