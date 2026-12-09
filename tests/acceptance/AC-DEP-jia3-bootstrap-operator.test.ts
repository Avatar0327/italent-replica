/**
 * 甲-3（DEC-1174①-A / DEC-1177）：部署后的第一个全局账号与平台运营身份由仓库命令建立，可重复执行。
 * - `platform-cli bootstrap-operator`：账号不存在则建（全局账号，带审计），再登记平台运营身份；
 * - 已有有效运营时再跑 bootstrap（同邮箱或换邮箱）：退出码非零、数据不动；同邮箱保留“已登记”提示（第 2 轮 P2-1）；
 * - `grant-operator` 对已登记的账号给“已登记”并以 0 退出；账号停用时拒绝，不静默登记；
 * - 连接角色仍须是非超级用户、非 BYPASSRLS 的迁移角色（口径 = 手册 §2.1 / §5）。
 * CLI 用例起真实子进程连真 PG（PGlite 无连接串，跳过）；超级用户分片连接角色会被 CLI 拒绝，同样跳过，由普通角色分片覆盖。
 */
import { readFileSync } from 'node:fs';
import { isActivePlatformOperator, revokePlatformOperator, setUserStatus, sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { bootstrapOperator } from '../../apps/api/src/ops/bootstrap-operator.js';
import { platformCounts, runPlatformCli, userExists } from './support/jia3-deploy.js';
import { newUser, PLATFORM, seedOperator } from './support/platform-api.js';
import { tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const baseUrl = process.env.TEST_DATABASE_URL;

let cliUrl: string | undefined;
let restrictedRole = false;

/** 以真实子进程跑 platform-cli；连接串经环境变量传入。 */
const cli = (args: string[]) => runPlatformCli(args, { DATABASE_URL: cliUrl! });

describe('AC-DEP-jia3 / DEC-1177：首个平台运营账号（CLI，真 PG 普通角色）', () => {
  beforeAll(async () => {
    if (!baseUrl) return;
    const { db } = testDb();
    const rows = (await db.execute(
      sql`SELECT current_database() AS name, NOT (rolsuper OR rolbypassrls) AS restricted
          FROM pg_roles WHERE rolname = current_user`,
    )) as unknown as { name: string; restricted: boolean }[];
    const url = new URL(baseUrl);
    url.pathname = `/${rows[0]!.name}`;
    cliUrl = url.toString();
    restrictedRole = rows[0]!.restricted;
  });

  const runnable = Boolean(baseUrl);
  const email = `bootstrap-${uniqueSuffix()}@example.com`;

  it.skipIf(!runnable)(
    '空库上 bootstrap-operator：建账号并登记运营；同邮箱重复执行退出码非零、保留“已登记”提示、数据不动',
    async (ctx) => {
      if (!restrictedRole) return ctx.skip();
      const first = cli(['bootstrap-operator', '--email', email, '--name', '首位平台运营']);
      expect(first.stderr).toBe('');
      expect(first.status).toBe(0);
      const created = JSON.parse(first.stdout) as { status: string; userId: string; userCreated: boolean };
      expect(created).toMatchObject({ status: 'registered', userCreated: true });
      expect(await isActivePlatformOperator(testDb().db, created.userId)).toBe(true);

      const before = await platformCounts(testDb().db);
      const again = cli(['bootstrap-operator', '--email', email.toUpperCase()]);
      expect(again.status).toBe(1);
      expect(again.stderr).toContain('已登记');
      expect(again.stderr).not.toContain('revision');
      expect(await platformCounts(testDb().db)).toEqual(before);
    },
    120_000,
  );

  it.skipIf(!runnable)(
    '已有有效运营时换邮箱重跑 bootstrap-operator：退出码非零，不建号、不授权、不记审计',
    async (ctx) => {
      if (!restrictedRole) return ctx.skip();
      const other = `bootstrap-other-${uniqueSuffix()}@example.com`;
      const before = await platformCounts(testDb().db);
      const denied = cli(['bootstrap-operator', '--email', other]);
      expect(denied.status).toBe(1);
      expect(denied.stderr).toContain('grant-operator');
      expect(await platformCounts(testDb().db)).toEqual(before);
      expect(await userExists(testDb().db, other)).toBe(false);
    },
    120_000,
  );

  it.skipIf(!runnable)(
    'grant-operator 对已登记账号：同样给“已登记”，不再报 revision 已不是 0',
    async (ctx) => {
      if (!restrictedRole) return ctx.skip();
      const user = await newUser(testDb().db, 'grant-again');
      const first = cli(['grant-operator', '--email', user.email!]);
      expect(first.status).toBe(0);
      const again = cli(['grant-operator', '--email', user.email!]);
      expect(again.status).toBe(0);
      expect(again.stdout).toContain('已登记');
      expect(again.stderr).not.toContain('revision');
    },
    120_000,
  );

  it.skipIf(!runnable)(
    '超级用户 / BYPASSRLS 连接拒绝执行（迁移角色口径不放宽）',
    async (ctx) => {
      if (restrictedRole) {
        // 普通角色分片：换一个超级用户连不上也无法构造，改验口径文字存在于拒绝路径（超级用户分片直接覆盖）
        return ctx.skip();
      }
      const denied = cli(['bootstrap-operator', '--email', email]);
      expect(denied.status).toBe(1);
      expect(denied.stderr).toContain('超级用户或带 BYPASSRLS');
    },
    120_000,
  );
});

describe('AC-DEP-jia3 / DEC-1177：登记后的第一次带身份调用', () => {
  it('刚登记的运营账号能调通平台接口；账号停用后被拒', async () => {
    const { db } = testDb();
    const api = tenantApi(db, { authorize: undefined });
    const operator = await seedOperator(db, 'first-call');
    const ok = await api.request('GET', `${PLATFORM}/command-failures`, { user: operator.id });
    expect(ok.status).toBe(200);
    const meta = { actorUserId: null, commandId: `disable-${uniqueSuffix()}` };
    await setUserStatus(db, { userId: operator.id, status: 'disabled', expectedRevision: operator.revision }, meta);
    const denied = await api.request('GET', `${PLATFORM}/command-failures`, { user: operator.id });
    expect(denied.status).toBe(401);
  });

  it('反向：有效账号但没登记为平台运营，调平台接口得 403 FORBIDDEN（PLATFORM_OPERATOR_REQUIRED）', async () => {
    const { db } = testDb();
    const api = tenantApi(db, { authorize: undefined });
    const outsider = await newUser(db, 'not-operator');
    const res = await api.request('GET', `${PLATFORM}/command-failures`, { user: outsider.id });
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).toContain('FORBIDDEN');
    expect(text).toContain('PLATFORM_OPERATOR_REQUIRED');
  });
});

describe('AC-DEP-jia3 / DEC-1177：grant-operator 口径（createAccount=false）的边界（PGlite 与 PG 都跑）', () => {
  const newMeta = () => ({ actorUserId: null, commandId: `cli-${uniqueSuffix()}` });

  it('撤销过的运营重新登记：按当前 revision 生效；账号停用时拒绝', async () => {
    const { db } = testDb();
    const operator = await seedOperator(db, 'revoked');
    await revokePlatformOperator(db, { userId: operator.id, expectedRevision: 1 }, newMeta());
    expect(await isActivePlatformOperator(db, operator.id)).toBe(false);
    const again = await bootstrapOperator(db, { email: operator.email!, createAccount: false }, newMeta);
    expect(again).toMatchObject({ status: 'registered', userCreated: false });
    expect(await isActivePlatformOperator(db, operator.id)).toBe(true);

    const gone = await newUser(db, 'disabled-op');
    await setUserStatus(db, { userId: gone.id, status: 'disabled', expectedRevision: gone.revision }, newMeta());
    await expect(bootstrapOperator(db, { email: gone.email!, createAccount: false }, newMeta)).rejects.toThrow(
      '已停用',
    );
  });

  it('对不存在的账号报错而不顺手建号；对已登记账号幂等（大小写不敏感）', async () => {
    const { db } = testDb();
    const email = `missing-${uniqueSuffix()}@example.com`;
    await expect(bootstrapOperator(db, { email, createAccount: false }, newMeta)).rejects.toThrow('账号不存在');
    expect(await userExists(db, email)).toBe(false);
    const user = await seedOperator(db, 'idem');
    const repeat = await bootstrapOperator(db, { email: user.email!.toUpperCase(), createAccount: false }, newMeta);
    expect(repeat).toMatchObject({ status: 'already-registered', userId: user.id, userCreated: false });
  });
});

describe('AC-DEP-jia3 / P0：机密不进进程参数（platform-cli）', () => {
  it('--target-url 带口令：拒绝执行，提示改用 TARGET_DATABASE_URL，且错误信息不回显口令', () => {
    const secret = `pw-${uniqueSuffix()}`;
    const result = runPlatformCli(
      ['restore', '--in', 'nonexistent.itb', '--target-url', `postgres://app_owner:${secret}@db.example.com/restore`],
      { DATABASE_URL: 'postgres://app_owner@db.example.com/live' },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('TARGET_DATABASE_URL');
    expect(result.stdout + result.stderr).not.toContain(secret);
  });
});

describe('AC-DEP-jia3 / DEC-1174①-A：手册、命令与示例配置不漂移', () => {
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
  const manual = read('docs/06_部署/01_部署运行手册.md');

  it('手册写的首位运营命令真实存在，且不再引用不存在的“初始化脚本”', () => {
    const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;
    expect(scripts['platform:bootstrap-operator']).toContain('platform-cli.js bootstrap-operator');
    expect(manual).toContain('pnpm platform:bootstrap-operator');
    expect(manual).not.toContain('初始化脚本');
  });

  it('手册写明集群角色前置（42501）、迁移角色 app_owner 口径与升级维护窗口', () => {
    for (const text of [
      '42501',
      'CREATE ROLE app_user',
      'GRANT app_user, app_platform TO app_owner, app',
      'pnpm db:migrate',
    ]) {
      expect(manual).toContain(text);
    }
    expect(manual).toContain('升级一律在停写的维护窗口执行');
    expect(manual).toContain('openssl rand -base64 32');
  });

  it('.env.example 带上手册提到的键名（只有键名）', () => {
    const example = read('.env.example');
    for (const key of ['ONBOARDING_CODE_KEY', 'SUCCESSION_SCHEDULER_INTERVAL_MS']) {
      expect(example).toMatch(new RegExp(`^${key}=$`, 'm'));
      expect(manual).toContain(key);
    }
  });
  const section = (from: string, to: string) => manual.slice(manual.indexOf(from), manual.indexOf(to));
  /** 手册里所有围栏代码块（bash / sql 等）拼在一起。 */
  const codeBlocks = (text: string) => [...text.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].map((m) => m[1]!);

  it('P0：手册的命令行示例不把口令或签名主密钥放进进程参数', () => {
    const commands = codeBlocks(manual).join('\n');
    for (const forbidden of ['-v owner_pw', '-v app_pw', '-hmac', 'openssl dgst', '--target-url', 'curl -s']) {
      expect(commands, forbidden).not.toContain(forbidden);
    }
    // 改用的做法：psql \password、PGPASSFILE、环境文件注入、环境变量传目标库、专用检查脚本
    for (const required of ['\\password', 'PGPASSFILE', 'TARGET_DATABASE_URL', 'node scripts/check-first-deploy.mjs']) {
      expect(commands, required).toContain(required);
    }
    expect(manual).toContain('进程参数');
  });

  it('P2-2：启动 API 与首次鉴权检查拆成独立步骤，检查由脚本断言真实状态码', () => {
    const blocks = codeBlocks(section('### 2.5', '## 3.'));
    const start = blocks.find((block) => block.includes('apps/api/dist/server.js'));
    expect(start).toBeDefined();
    expect(start).not.toContain('check-first-deploy');
    expect(start).not.toContain('healthz');
    expect(blocks.some((block) => block.includes('node scripts/check-first-deploy.mjs'))).toBe(true);
    expect(manual).toContain('另开一个终端');
  });

  it('P2-4：F-27 继任主体的请求体是 { "value": <用户 UUID> }，并先读 ETag 填 If-Match', () => {
    const f27 = section('### 3.1', '### 3.2');
    expect(f27).toContain('{"value":"<用户 UUID>"}');
    expect(f27).toContain('ETag');
    expect(f27).toContain('If-Match');
    expect(f27).not.toContain('体为该用户 ID');
  });

  it('P3：给出直接安装仓库锁定版本 pnpm 的方式（不依赖 corepack）', () => {
    const locked = (JSON.parse(read('package.json')) as { packageManager: string }).packageManager;
    expect(manual).toContain(`npm install -g ${locked}`);
    expect(manual).toContain('pnpm --version');
  });

  it('P2-3：手册写明常规迁移遇到超级用户 / BYPASSRLS 连接会拒绝（非零退出）并给出升级例外的开关', () => {
    const roles = section('### 2.1', '### 2.2');
    expect(roles).toContain('拒绝');
    expect(roles).toContain('MIGRATE_ALLOW_PRIVILEGED_UPGRADE');
    expect(manual).not.toContain('打印警告（不拒绝）');
  });
});
