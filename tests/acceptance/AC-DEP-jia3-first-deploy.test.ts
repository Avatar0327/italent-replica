/**
 * 甲-3 第 2 轮：DEC-1177 整条首次部署链路要有可执行的通过判定（P2-2），常规迁移拒绝错误角色（P2-3），
 * F-27 继任主体的配置步骤按现有接口的请求体实测（P2-4）。
 * - 链路（空库 → 迁移 → 启动 API → 建首个平台运营 → 一次鉴权调用）只在普通角色（app_owner）分片跑：
 *   迁移脚本拒绝特权角色，连接串经环境变量传给子进程，不进命令行参数；
 * - 迁移角色门禁只在超级用户分片跑（需要一个特权连接）；普通角色分片由链路用例证明常规迁移照常成功。
 */
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { devIdentityHeaders } from '../../apps/api/src/identity.js';
import { useTestDb } from '@italent/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectedRoleIsRestricted,
  createEmptyDatabase,
  type EmptyDatabase,
  migrateEmptyDatabaseBefore,
  repoRoot,
  runMigrate,
  runNode,
  runPlatformCli,
  startApi,
} from './support/jia3-deploy.js';
import { seedTenantWithMember, tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();
const adminUrl = process.env.TEST_DATABASE_URL;
const journalEntries = (
  JSON.parse(readFileSync(`${repoRoot}packages/db/migrations/meta/_journal.json`, 'utf8')) as { entries: unknown[] }
).entries.length;
const CHECK_SCRIPT = 'scripts/check-first-deploy.mjs';

let restricted = false;
beforeAll(async () => {
  if (adminUrl) restricted = await connectedRoleIsRestricted(testDb().db);
});

const objectsIn = (db: EmptyDatabase) =>
  db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN ('public', 'drizzle')`);

describe('AC-DEP-jia3 / P2-3：常规迁移拒绝特权角色（超级用户分片）', () => {
  const databases: EmptyDatabase[] = [];
  afterAll(async () => {
    for (const db of databases) await db.drop();
  });

  it.skipIf(!adminUrl)(
    '空库用超级用户 / BYPASSRLS 连接迁移：非零退出，且没有建出任何迁移对象',
    async (ctx) => {
      if (restricted) return ctx.skip();
      const db = await createEmptyDatabase(adminUrl!);
      databases.push(db);
      const result = runMigrate({ DATABASE_URL: db.url });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('app_owner');
      expect(result.stdout).not.toContain('迁移完成');
      expect(await objectsIn(db)).toEqual([{ n: 0 }]);
      // 升级例外只给“已有迁移记录、且 0054 尚未执行”的旧库：开关本身不能让空库放行
      const withSwitch = runMigrate({ DATABASE_URL: db.url, MIGRATE_ALLOW_PRIVILEGED_UPGRADE: '1' });
      expect(withSwitch.status).toBe(1);
      expect(await objectsIn(db)).toEqual([{ n: 0 }]);
    },
    180_000,
  );

  it.skipIf(!adminUrl)(
    'DEC-190 例外：0054 之前的旧库、显式开关、特权连接 → 允许升级；缺开关仍拒绝',
    async (ctx) => {
      if (restricted) return ctx.skip();
      const db = await createEmptyDatabase(adminUrl!);
      databases.push(db);
      await migrateEmptyDatabaseBefore(db, '_contract_calibration');
      const refused = runMigrate({ DATABASE_URL: db.url });
      expect(refused.status).toBe(1);
      const allowed = runMigrate({ DATABASE_URL: db.url, MIGRATE_ALLOW_PRIVILEGED_UPGRADE: '1' });
      expect(allowed.stderr).toContain('警告');
      expect(allowed.status).toBe(0);
      expect(allowed.stdout).toContain('迁移完成');
    },
    240_000,
  );
});

describe('AC-DEP-jia3 / DEC-1177：从空库到第一次带身份调用（普通角色分片）', () => {
  let target: EmptyDatabase | undefined;
  afterAll(async () => {
    await target?.drop();
  });

  it.skipIf(!adminUrl)(
    '空库 → 迁移 → bootstrap → 起 API → 鉴权检查：每一步都有断言',
    async (ctx) => {
      if (!restricted) return ctx.skip();
      target = await createEmptyDatabase(adminUrl!);
      const env = { DATABASE_URL: target.url };

      // 1) 迁移：退出码 0，迁移条数 = journal 条数，所有表都归迁移角色
      const migrated = runMigrate(env);
      expect(migrated.stderr).toBe('');
      expect(migrated.status).toBe(0);
      expect(migrated.stdout).toContain('迁移完成');
      const [applied] = await target.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations',
      );
      expect(applied!.n).toBe(journalEntries);
      const owners = await target.query<{ tableowner: string; me: string }>(
        `SELECT DISTINCT tableowner, current_user AS me FROM pg_tables WHERE schemaname = 'public'`,
      );
      expect(owners).toHaveLength(1);
      expect(owners[0]!.tableowner).toBe(owners[0]!.me);

      // 2) 建首个平台运营：输出里的 userId 就是后面鉴权要用的账号
      const email = `first-deploy-${randomBytes(6).toString('hex')}@example.com`;
      const created = runPlatformCli(['bootstrap-operator', '--email', email], env);
      expect(created.status).toBe(0);
      const { status, userId } = JSON.parse(created.stdout) as { status: string; userId: string };
      expect(status).toBe('registered');

      // 3) 起真实 API 进程；4) 对它做鉴权断言：脚本与内联各一次（内联按真实 HTTP 状态码与响应体判定）
      const secret = randomBytes(32).toString('hex');
      const api = await startApi({ ...env, DEV_IDENTITY_SECRET: secret, SUCCESSION_SCHEDULER: 'off' });
      try {
        const url = `${api.baseUrl}/api/platform/command-failures`;
        expect((await fetch(url)).status).toBe(401);
        const signed = await fetch(url, { headers: devIdentityHeaders(secret, userId) });
        expect(signed.status).toBe(200);
        expect(Array.isArray(((await signed.json()) as { items: unknown[] }).items)).toBe(true);

        const checkEnv = { API_BASE_URL: api.baseUrl, FIRST_OPERATOR_USER_ID: userId, DEV_IDENTITY_SECRET: secret };
        const pass = runNode([CHECK_SCRIPT], checkEnv);
        expect(pass.stdout).toContain('首次部署检查通过');
        expect(pass.status).toBe(0);
        expect(pass.stdout + pass.stderr).not.toContain(secret);

        const wrong = runNode([CHECK_SCRIPT], { ...checkEnv, DEV_IDENTITY_SECRET: randomBytes(32).toString('hex') });
        expect(wrong.status).toBe(1);
        expect(wrong.stdout).toContain('首次部署检查未通过');
      } finally {
        await api.stop();
      }
    },
    300_000,
  );
});

describe('AC-DEP-jia3 / P2-2：检查脚本本身（不需要数据库）', () => {
  it('连不上 API 时退出码非零并说明未通过，不会因为 curl 式的“连上就算成功”而误报通过', () => {
    const result = runNode([CHECK_SCRIPT], {
      API_BASE_URL: 'http://127.0.0.1:9',
      FIRST_OPERATOR_USER_ID: '00000000-0000-4000-8000-000000000000',
      DEV_IDENTITY_SECRET: randomBytes(32).toString('hex'),
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('首次部署检查未通过');
  });

  it('缺少必要环境变量时直接报缺哪一个（机密只从环境变量读，不接受命令行参数）', () => {
    const result = runNode([CHECK_SCRIPT, '--secret=x'], { API_BASE_URL: 'http://127.0.0.1:9' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('DEV_IDENTITY_SECRET');
  });
});

describe('AC-DEP-jia3 / P0：签名头由脚本在进程内算出，经标准输入交给 curl（不进进程参数）', () => {
  it('dev-identity-headers 输出的两行头与 API 校验用的签名一致，缺变量时报错', () => {
    const secret = randomBytes(32).toString('hex');
    const userId = '11111111-1111-4111-8111-111111111111';
    const ok = runNode(['scripts/dev-identity-headers.mjs'], { DEV_IDENTITY_SECRET: secret, IDENTITY_USER_ID: userId });
    expect(ok.status).toBe(0);
    const expected = devIdentityHeaders(secret, userId);
    expect(ok.stdout.trim().split('\n')).toEqual(Object.entries(expected).map(([name, value]) => `${name}: ${value}`));
    expect(ok.stdout).not.toContain(secret);
    const bad = runNode(['scripts/dev-identity-headers.mjs'], { IDENTITY_USER_ID: userId });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('DEV_IDENTITY_SECRET');
  });
});

describe('AC-DEP-jia3 / P2-4：F-27 继任系统主体的配置请求（按手册 §3.1 的步骤）', () => {
  const KEY = 'succession.system_principal_user_id';
  const PATH = `/api/tenant/settings/${KEY}`;

  it('裸 UUID 请求体被拒 400；先读 ETag，再以 { value } 与 If-Match 写入得 200 并读回', async () => {
    const { db } = testDb();
    const api = tenantApi(db);
    const { tenant, user } = await seedTenantWithMember(db, 'f27');
    const as = { user: user.id, tenant: tenant.id };

    const bare = await api.request('PUT', PATH, { ...as, ifMatch: 0, body: user.id });
    expect(bare.status).toBe(400);

    const current = await api.request('GET', PATH, as);
    expect(current.status).toBe(200);
    const etag = current.headers.get('etag')!;
    expect(etag).toMatch(/^"\d+"$/);

    const put = await api.request('PUT', PATH, { ...as, ifMatch: etag.replaceAll('"', ''), body: { value: user.id } });
    expect(put.status, await put.clone().text()).toBe(200);
    const after = await api.request('GET', PATH, as);
    expect(((await after.json()) as { value: unknown }).value).toBe(user.id);
  });
});
