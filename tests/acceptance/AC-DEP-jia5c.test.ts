/**
 * AC-DEP-jia5c（甲-5c1，DEC-1259）：DB 指标只读端点 GET /ops/metrics/db——运维令牌鉴权 + 连接池指标。
 * 令牌与租户身份互不相通：不认租户成员、不读租户数据；没配令牌一律 401（fail-closed）。
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createApp, type ErrorBody } from '@italent/api';
import { createPgDb, sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { applicationSessions } from '../../scripts/check-deploy-target.mjs';
import { applicationNameFromEnv, databaseFromEnv } from '../../apps/api/src/database.js';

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

// 甲-5c1 第 3 轮：连接名只从一处确定（URL 查询参数 / 选项 / 字节上限 / 入口开关）
describe('AC-DEP-jia5c1-r3 / 连接名一致性与入口开关', () => {
  const FAKE = 'postgres://u:p@localhost:1/none';

  it('多字节版本名：生成的连接名不超过 63 字节，且不把汉字切半', async () => {
    const base = applicationNameFromEnv({ APP_VERSION: '版本'.repeat(7) });
    const handle = createPgDb(FAKE, { applicationName: base, perProcessName: true });
    try {
      const name = handle.applicationName!;
      expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63);
      expect(name.startsWith('italent-api:')).toBe(true);
      expect(name).toMatch(/#[0-9a-f]{12}$/);
      expect(name).not.toContain('\uFFFD');
      expect(/^[\x20-\x7e]+$/.test(name)).toBe(true); // 纯可见 ASCII：服务端不会再改写
    } finally {
      await handle.close();
    }
  });

  it('随机后缀只在长驻 API 入口显式开启：databaseFromEnv 缺省（demo/cli 等）不带后缀', async () => {
    const env = { NODE_ENV: 'production', DATABASE_URL: FAKE };
    const plain = (await databaseFromEnv(env))!;
    const api = (await databaseFromEnv(env, { perProcessName: true }))!;
    try {
      expect(plain.applicationName).toBe('italent-api:dev');
      expect(api.applicationName).toMatch(/^italent-api:dev#[0-9a-f]{12}$/);
    } finally {
      await Promise.all([plain.close(), api.close()]);
    }
    const read = (rel: string) => readFileSync(new URL(`../../apps/api/src/${rel}`, import.meta.url), 'utf8');
    expect(read('server.ts')).toMatch(/databaseFromEnv\([^)]*perProcessName:\s*true/);
    expect(read('demo/cli.ts')).not.toContain('perProcessName');
  });
});

// 第 4 轮：未开启 perProcessName 时完全保留驱动解析；开启时按驱动取值（重复参数取最后一个、空值保持为空）
describe('AC-DEP-jia5c1-r4 / 驱动解析语义（重复 / 空 / 片段）', () => {
  const FAKE = 'postgres://u:p@localhost:1/none';
  const withQuery = (mutate: (u: URL) => void) => {
    const url = new URL(FAKE);
    mutate(url);
    return url.toString();
  };
  const dup = withQuery((u) => {
    u.searchParams.append('application_name', 'ops');
    u.searchParams.append('application_name', 'italent-api:v1');
  });

  it('重复 application_name：与驱动一致取最后一个（未开启与开启都是）', async () => {
    const plain = createPgDb(dup, { applicationName: 'italent-api:dev' });
    const per = createPgDb(dup, { applicationName: 'italent-api:dev', perProcessName: true });
    try {
      expect(plain.applicationName).toBe('italent-api:v1');
      expect(per.applicationName).toMatch(/^italent-api:v1#[0-9a-f]{12}$/);
    } finally {
      await Promise.all([plain.close(), per.close()]);
    }
  });

  it('空 application_name：不得变成默认名（未开启与开启都保持为空，不报本进程名）', async () => {
    const url = withQuery((u) => u.searchParams.set('application_name', ''));
    const plain = createPgDb(url, { applicationName: 'italent-api:dev' });
    const per = createPgDb(url, { applicationName: 'italent-api:dev', perProcessName: true });
    try {
      expect(plain.applicationName).toBeUndefined();
      expect(per.applicationName).toBeUndefined();
    } finally {
      await Promise.all([plain.close(), per.close()]);
    }
  });

  it.each([
    ['target_session_attrs=read-write', 'target_session_attrs', 'read-write'],
    ['sslmode=disable', 'ssl', false],
    ['connect_timeout=15', 'connect_timeout', 15],
  ] as const)(
    'URL 片段（%s#pool）：驱动初始化成功，片段不并入查询参数，驱动解析值不变',
    async (pair, optionKey, expected) => {
      const [key, value] = pair.split('=') as [string, string];
      const url = `${withQuery((u) => {
        u.searchParams.set('application_name', 'ops');
        u.searchParams.set(key, value);
      })}#pool`;
      const handle = createPgDb(url, { applicationName: 'italent-api:dev', perProcessName: true });
      try {
        expect(handle.applicationName).toMatch(/^ops#[0-9a-f]{12}$/);
        const { options } = (handle.db as unknown as { $client: { options: Record<string, unknown> } }).$client;
        expect(options[optionKey]).toBe(expected);
      } finally {
        await handle.close();
      }
    },
  );
});

describe.runIf(Boolean(process.env.TEST_DATABASE_URL))(
  'AC-DEP-jia5c1-r3/r4 / 服务端实际连接名 = 句柄名 = 指标名（真 PG）',
  () => {
    async function dbUrl(mutate: (url: URL) => void = () => undefined): Promise<string> {
      const [{ name }] = (await testDb().db.execute(sql`SELECT current_database() AS name`)) as unknown as [
        { name: string },
      ];
      const url = new URL(process.env.TEST_DATABASE_URL!);
      url.pathname = `/${name}`;
      mutate(url);
      return url.toString();
    }
    const serverName = async (db: ReturnType<typeof createPgDb>['db']) =>
      ((await db.execute(sql`SELECT current_setting('application_name') AS n`)) as unknown as [{ n: string }])[0].n;

    async function expectConsistent(url: string, applicationName: string, perProcessName = true) {
      const handle = createPgDb(url, { applicationName, perProcessName });
      try {
        const app = createApp({
          db: handle.db,
          opsMetrics: { token: TOKEN, poolMax: 10, poolApplicationName: handle.applicationName! },
        });
        expect(Buffer.byteLength(handle.applicationName!)).toBeLessThanOrEqual(63);
        expect(await serverName(handle.db)).toBe(handle.applicationName);
        const res = await app.request(PATH, { headers: bearer(TOKEN) });
        const { pool } = (await res.json()) as { pool: Record<string, number> };
        expect(pool.sessions).toBeGreaterThanOrEqual(1);
        return handle.applicationName!;
      } finally {
        await handle.close();
      }
    }

    it('DATABASE_URL 带 application_name 查询参数（并带 sslmode）：服务端实际名 = handle.applicationName，本进程占用 ≥1', async () => {
      const url = await dbUrl((u) => {
        u.searchParams.set('sslmode', 'disable');
        u.searchParams.set('application_name', 'ops-set-name');
      });
      expect(await expectConsistent(url, 'italent-api:dev')).toMatch(/^ops-set-name#[0-9a-f]{12}$/);
    });

    it('多字节版本名：服务端实际名 = handle.applicationName，本进程占用 ≥1', async () => {
      await expectConsistent(await dbUrl(), applicationNameFromEnv({ APP_VERSION: '版本'.repeat(7) }));
    });

    it('重复 application_name（取最后一个）：未开启 / 开启都与服务端一致；迁移角色会话的部署检查仍计到 1', async () => {
      const url = await dbUrl((u) => {
        u.searchParams.append('application_name', 'ops');
        u.searchParams.append('application_name', 'italent-api:v1');
      });
      expect(await expectConsistent(url, 'italent-api:dev', false)).toBe('italent-api:v1');
      expect(await expectConsistent(url, 'italent-api:dev', true)).toMatch(/^italent-api:v1#[0-9a-f]{12}$/);
      // 后台脚本（迁移角色、未开启随机后缀）占着一条连接时，部署检查按前缀计到它
      const script = createPgDb(url, { applicationName: 'italent-api:dev' });
      try {
        await script.db.execute(sql`SELECT 1`);
        const query = async (text: string) => (await testDb().db.execute(sql.raw(text))) as unknown as never[];
        const { marked } = await applicationSessions(query, 'no_such_role');
        expect(marked).toBeGreaterThanOrEqual(1);
      } finally {
        await script.close();
      }
    });

    it('空 application_name：服务端实际名保持为空，不变成默认名', async () => {
      const url = await dbUrl((u) => u.searchParams.set('application_name', ''));
      const handle = createPgDb(url, { applicationName: 'italent-api:dev' });
      try {
        expect(await serverName(handle.db)).toBe('');
        expect(handle.applicationName).toBeUndefined();
      } finally {
        await handle.close();
      }
    });

    it.each(['target_session_attrs=read-write', 'sslmode=disable', 'connect_timeout=15'])(
      'URL 片段（%s#pool）：驱动初始化成功且能连上，服务端名 = handle 名',
      async (pair) => {
        const [key, value] = pair.split('=') as [string, string];
        const url = `${await dbUrl((u) => {
          u.searchParams.set('application_name', 'ops');
          u.searchParams.set(key, value);
        })}#pool`;
        expect(await expectConsistent(url, 'italent-api:dev')).toMatch(/^ops#[0-9a-f]{12}$/);
      },
    );
  },
);
