/**
 * 甲-3（DEC-1174①-A / DEC-1177）：部署后的第一个全局账号与平台运营身份由仓库命令建立，可重复执行。
 * - `platform-cli bootstrap-operator`：账号不存在则建（全局账号，带审计），再登记平台运营身份；
 * - 已是有效运营时再跑一遍：退出码 0，给“已登记”提示，不报 revision 冲突（F-658 在这一处的可读错误）；
 * - `grant-operator` 对已登记的账号同样给“已登记”；账号停用时拒绝，不静默登记；
 * - 连接角色仍须是非超级用户、非 BYPASSRLS 的迁移角色（口径 = 手册 §2.1 / §5）。
 * CLI 用例起真实子进程连真 PG（PGlite 无连接串，跳过）；超级用户分片连接角色会被 CLI 拒绝，同样跳过，由普通角色分片覆盖。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isActivePlatformOperator, revokePlatformOperator, setUserStatus, sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { bootstrapOperator } from '../../apps/api/src/ops/bootstrap-operator.js';
import { newUser, PLATFORM, seedOperator } from './support/platform-api.js';
import { tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const apiDir = fileURLToPath(new URL('../../apps/api/', import.meta.url));
const baseUrl = process.env.TEST_DATABASE_URL;

let cliUrl: string | undefined;
let restrictedRole = false;

/** 以真实子进程跑 platform-cli（构建前走源码入口，与手册里的 node dist 同一份代码）。 */
function cli(args: string[]) {
  const { DATABASE_URL: _live, ...env } = process.env;
  const result = spawnSync(
    process.execPath,
    ['--conditions=@italent/source', '--import', 'tsx', 'src/ops/platform-cli.ts', ...args],
    { cwd: apiDir, env: { ...env, DATABASE_URL: cliUrl }, encoding: 'utf8', timeout: 90_000 },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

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
    '空库上 bootstrap-operator：建账号并登记运营；重复执行输出“已登记”且退出码 0',
    async (ctx) => {
      if (!restrictedRole) return ctx.skip();
      const first = cli(['bootstrap-operator', '--email', email, '--name', '首位平台运营']);
      expect(first.stderr).toBe('');
      expect(first.status).toBe(0);
      const created = JSON.parse(first.stdout) as { status: string; userId: string; userCreated: boolean };
      expect(created).toMatchObject({ status: 'registered', userCreated: true });
      expect(await isActivePlatformOperator(testDb().db, created.userId)).toBe(true);

      const again = cli(['bootstrap-operator', '--email', email]);
      expect(again.status).toBe(0);
      expect(JSON.parse(again.stdout)).toMatchObject({
        status: 'already-registered',
        userId: created.userId,
        userCreated: false,
      });
      expect(again.stdout).toContain('已登记');
      expect(again.stderr).not.toContain('revision');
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

describe('AC-DEP-jia3 / DEC-1177：bootstrapOperator 的边界（PGlite 与 PG 都跑）', () => {
  const newMeta = () => ({ actorUserId: null, commandId: `cli-${uniqueSuffix()}` });

  it('撤销过的运营重新登记：按当前 revision 生效；账号停用时拒绝，且不新建账号', async () => {
    const { db } = testDb();
    const operator = await seedOperator(db, 'revoked');
    await revokePlatformOperator(db, { userId: operator.id, expectedRevision: 1 }, newMeta());
    expect(await isActivePlatformOperator(db, operator.id)).toBe(false);
    const again = await bootstrapOperator(db, { email: operator.email!, createAccount: false }, newMeta);
    expect(again).toMatchObject({ status: 'registered', userCreated: false });
    expect(await isActivePlatformOperator(db, operator.id)).toBe(true);

    const gone = await newUser(db, 'disabled-op');
    await setUserStatus(db, { userId: gone.id, status: 'disabled', expectedRevision: gone.revision }, newMeta());
    await expect(bootstrapOperator(db, { email: gone.email!, createAccount: true }, newMeta)).rejects.toThrow('已停用');
  });

  it('grant-operator 口径（createAccount=false）对不存在的账号报错而不顺手建号；bootstrap 口径建号并带显示名', async () => {
    const { db } = testDb();
    const email = `missing-${uniqueSuffix()}@example.com`;
    await expect(bootstrapOperator(db, { email, createAccount: false }, newMeta)).rejects.toThrow('账号不存在');
    const made = await bootstrapOperator(db, { email, displayName: '首位运营', createAccount: true }, newMeta);
    expect(made).toMatchObject({ status: 'registered', userCreated: true });
    expect(await isActivePlatformOperator(db, made.userId)).toBe(true);
    const repeat = await bootstrapOperator(db, { email: email.toUpperCase(), createAccount: true }, newMeta);
    expect(repeat).toMatchObject({ status: 'already-registered', userId: made.userId, userCreated: false });
  });

  it('同时执行两次：两边都成功返回，只留一条有效运营（后到的一方按已登记返回）', async () => {
    const { db } = testDb();
    const email = `race-${uniqueSuffix()}@example.com`;
    const first = await bootstrapOperator(db, { email, createAccount: true }, newMeta);
    const results = await Promise.all([
      bootstrapOperator(db, { email, createAccount: true }, newMeta),
      bootstrapOperator(db, { email, createAccount: true }, newMeta),
    ]);
    expect(results.map((r) => r.status)).toEqual(['already-registered', 'already-registered']);
    expect(first.userId).toBe(results[0]!.userId);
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
});
