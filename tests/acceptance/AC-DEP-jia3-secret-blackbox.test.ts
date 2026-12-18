/**
 * 甲-3 第 5 轮（DEC-385③）：机密回显的黑盒矩阵。不再按已知出口逐个举反例，而是从“手册里的每条命令”出发：
 * - 覆盖率：解析手册里出现的全部 node / pnpm 命令，每条都必须在下面的矩阵里有对应入口（或写明不读运行时机密），
 *   手册新增命令而矩阵没跟上即判红；
 * - 连接串：合成口令放进 URL 预检通过但驱动拒绝、URL 不合法、主机不可达（userinfo 与 ?password= 两处）三类输入，
 *   每个读连接串的入口都跑一遍，标准输出、标准错误里都不得出现口令，前两类还必须指出是哪个变量；
 * - 签名：签名放进响应的字段名、嵌套字段、字段值、错误码与消息、响应头与 ETag，两个带签名的脚本都跑一遍；
 * - 备份：核对固定 JSON 失败回执、离线解密诊断及演练拉起的探针环境。成功链路见 AC-TEN-06-schedule。
 * - 异常对象：API 共用连接入口抛出的异常，message / input / cause / stack 里都不得有口令。
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { backupChecksum, sealBackup, type TenantBackup } from '@italent/db';
import { describe, expect, it } from 'vitest';
import { databaseFromEnv } from '../../apps/api/src/database.js';
import { devIdentityHeaders } from '../../apps/api/src/identity.js';
import { apiDir, type RunResult, runNodeAsync, startApi, startFakeApi } from './support/jia3-deploy.js';
import { uniqueSuffix } from './support/unique.js';

type Env = Record<string, string>;
interface Entry {
  readonly variable: string;
  run(env: Env): Promise<RunResult>;
}

const MARK = `mark${uniqueSuffix().replaceAll('-', '')}`;
const TENANT = '22222222-2222-4222-8222-222222222222';
const WITNESS = '33333333-3333-4333-8333-333333333333';
const backupKey = randomBytes(32).toString('base64');
const backupEnv = { BACKUP_ENCRYPTION_KEY: backupKey, APP_VERSION: 'blackbox-fixture', JIA4B_UNREGISTERED_ENV: MARK };
const LIVE = 'postgres://app_owner@127.0.0.1:1/live';
const TSX = ['--conditions=@italent/source', '--import', 'tsx'];
const output = (r: RunResult) => r.stdout + r.stderr;
const manual = readFileSync(new URL('../../docs/06_部署/01_部署运行手册.md', import.meta.url), 'utf8');

const node =
  (...args: string[]) =>
  (env: Env) =>
    runNodeAsync(args, env);
const tsx =
  (file: string, ...args: string[]) =>
  (env: Env) =>
    runNodeAsync([...TSX, file, ...args], env, '', apiDir);
const cli = (...args: string[]) => tsx('src/ops/platform-cli.ts', ...args);
const live = (run: (env: Env) => Promise<RunResult>): Entry => ({ variable: 'DATABASE_URL', run });
const target = (command: string): Entry => ({
  variable: 'TARGET_DATABASE_URL',
  run: (env) => cli(command, '--in', 'nonexistent.itb')({ DATABASE_URL: LIVE, ...env }),
});
const server = (env: Env): Promise<RunResult> =>
  startApi({ ...env, DEV_IDENTITY_SECRET: 'x'.repeat(40) }).then(
    async (api) => (await api.stop(), { status: 0, stdout: api.output(), stderr: '' }),
    (error: Error) => ({ status: 1, stdout: '', stderr: error.message }),
  );

/** 手册里每条读连接串的命令（键与手册写法一致；源码入口与 dist 是同一份代码）。 */
const DB_ENTRIES: Record<string, Entry> = {
  'pnpm db:migrate': live(node('packages/db/scripts/migrate.mjs')),
  'node scripts/check-deploy-target.mjs': live(node('scripts/check-deploy-target.mjs', '--phase=deploy')),
  'pnpm platform:bootstrap-operator': live(cli('bootstrap-operator', '--email', 'ops@example.com')),
  'platform-cli grant-operator': live(cli('grant-operator', '--email', 'ops@example.com')),
  'platform-cli export': live(cli('export', '--tenant', TENANT, '--out', 'unused.itb')),
  'platform-cli backup-all': live((env) => cli('backup-all')({ ...backupEnv, ...env })),
  'platform-cli rebind-calc-formulas': live(cli('rebind-calc-formulas', '--tenant', TENANT)),
  'platform-cli restore': target('restore'),
  'platform-cli open': target('open'),
  'node apps/api/dist/ops/survey360-credentials.js': live(
    tsx('src/ops/survey360-credentials.ts', 'stats', '--version', '1'),
  ),
  'node apps/api/dist/server.js': live(server),
  'pnpm demo:seed': live((env) => tsx('src/demo/cli.ts')({ ...env, NODE_ENV: 'development' })),
};

const inputs: Record<string, { url: string; named: boolean }> = {
  'URL 预检通过、驱动拒绝（主机列表首项为空）': { url: `postgres://user:${MARK}@,h2/db`, named: true },
  'URL 不合法': { url: `postgres://user:${MARK}@@@:bad host/db`, named: true },
  '主机不可达（口令在 userinfo 与 ?password= 两处）': {
    url: `postgres://user:${MARK}@127.0.0.1:1/db?password=${MARK}x`,
    named: false,
  },
};

function expectNoBackupSecrets(log: string, label: string) {
  expect(log.includes(MARK), label).toBe(false);
  expect(log.includes(backupKey), label).toBe(false);
}

/** 甲-4b：核对 CLI 已有的固定回执及离线诊断。每项都启动手册中的命令。 */
const BACKUP_ENTRIES: Record<string, (folder: string) => Promise<void>> = {
  'platform-cli check-wal': async () => {
    for (const [label, { url }] of Object.entries(inputs)) {
      const result = await cli('check-wal')({ ...backupEnv, DATABASE_URL: url });
      expectNoBackupSecrets(output(result), label);
      expect(result.status, label).toBe(1);
      expect(JSON.parse(result.stdout), label).toEqual({
        ok: false,
        status: '不满足',
        reason: 'ARCHIVE_STATS_UNAVAILABLE',
      });
    }
  },
  'platform-cli drill': async (folder) => {
    const probe = join(folder, 'probe.cjs');
    const log = join(folder, 'probe.log');
    writeFileSync(
      probe,
      `#!/usr/bin/env node
const sentinels = ${JSON.stringify([MARK, backupKey])};
const leaked = Object.values(process.env).some(value => sentinels.some(secret => value.includes(secret)));
require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({ phase: process.argv[3], leaked }));
`,
      { mode: 0o700 },
    );
    const run = cli(
      'drill',
      '--tenant',
      TENANT,
      '--witness-tenant',
      WITNESS,
      '--probe-command',
      probe,
      '--verify-command',
      probe,
    );
    for (const [label, { url }] of Object.entries(inputs)) {
      rmSync(log, { force: true });
      const result = await run({ ...backupEnv, DATABASE_URL: url });
      expectNoBackupSecrets(output(result), label);
      expect(result.status, label).toBe(1);
      expect(JSON.parse(result.stdout), label).toMatchObject({
        ok: false,
        failure: 'EXPORT_FAILED',
        deploymentCheck: null,
        openedAt: null,
        witness: { samples: [{ phase: 'before', ok: true }] },
      });
      const probeLog = readFileSync(log, 'utf8');
      expectNoBackupSecrets(probeLog, label);
      expect(JSON.parse(probeLog), label).toEqual({ phase: 'before', leaked: false });
    }
  },
  'platform-cli inspect': async (folder) => {
    const backup: TenantBackup = {
      manifest: {
        format: 'italent-tenant-backup',
        formatVersion: 2,
        tenantId: TENANT,
        takenAt: '2026-01-01T00:00:00.000Z',
        codeVersion: backupEnv.APP_VERSION,
        migration: { count: 0, lastHash: '' },
        rowCounts: {},
        tableHashes: {},
        attachments: [],
        checksum: '',
      },
      platform: { tenants: [], users: [], systemSettings: [] },
      tables: {},
      jsonNulls: {},
    };
    backup.manifest.checksum = backupChecksum(backup);
    const file = join(folder, 'backup.itb');
    writeFileSync(file, sealBackup(backup, randomBytes(32)), { mode: 0o600 });
    const run = cli('inspect', '--in', file);
    for (const [key, reason] of [
      [backupKey, '备份无法解密'],
      [MARK, 'BACKUP_ENCRYPTION_KEY 须为 base64'],
    ] as const) {
      const result = await run({ ...backupEnv, BACKUP_ENCRYPTION_KEY: key });
      expectNoBackupSecrets(output(result), reason);
      expect(result.status, reason).toBe(1);
      expect(result.stderr).toContain(reason);
      expect(result.stdout).toBe('');
    }
  },
};
/** 手册里带签名发请求的命令。 */
const SIGNED: Record<string, string[]> = {
  'node scripts/dev-identity-request.mjs': [
    'scripts/dev-identity-request.mjs',
    'GET',
    `/api/platform/tenants/${TENANT}`,
  ],
  'node scripts/check-first-deploy.mjs': ['scripts/check-first-deploy.mjs'],
};
/** 不在上面两表里的手册命令：pnpm demo 只是拉起两个子进程（各自已在矩阵里）；安装与构建不读运行时机密。 */
const OTHERS: Record<string, readonly string[]> = {
  'pnpm demo': ['pnpm demo:seed', 'node apps/api/dist/server.js'],
  'pnpm install': [],
  'pnpm build': [],
};

function manualCommands(): string[] {
  const keys = new Set<string>();
  for (const [, path, sub, script] of manual.matchAll(
    /\bnode\s+(\S+?\.m?js)(?:\s+([a-z][\w-]*))?|\bpnpm\s+([a-z][\w:-]*)/g,
  )) {
    keys.add(script ? `pnpm ${script}` : path!.endsWith('platform-cli.js') ? `platform-cli ${sub}` : `node ${path}`);
  }
  return [...keys].sort();
}

describe('AC-DEP-jia3 / DEC-385③：手册里的每条命令都在黑盒矩阵里', () => {
  it('解析手册得到的命令集合 ⊆ 矩阵；pnpm demo 拉起的子进程也都在矩阵里', () => {
    const covered = new Set([
      ...Object.keys(DB_ENTRIES),
      ...Object.keys(BACKUP_ENTRIES),
      ...Object.keys(SIGNED),
      ...Object.keys(OTHERS),
    ]);
    const commands = manualCommands();
    expect(commands.length).toBeGreaterThan(10);
    expect(commands.filter((command) => !covered.has(command))).toEqual([]);
    for (const children of Object.values(OTHERS))
      for (const child of children) expect(DB_ENTRIES).toHaveProperty([child]);
  });
});

describe('AC-DEP-jia3 / P0-1：合成口令放进连接串，手册里每条读连接串的命令都不回显', () => {
  for (const [label, { url, named }] of Object.entries(inputs)) {
    it(`${label}：非零退出，标准输出与标准错误都没有口令${named ? '，并指出变量名' : ''}`, async () => {
      const results = await Promise.all(
        Object.entries(DB_ENTRIES).map(async ([name, entry]) => ({
          name,
          entry,
          result: await entry.run({ [entry.variable]: url }),
        })),
      );
      const problems = results.flatMap(({ name, entry, result }) => [
        ...(result.status === 0 ? [`${name}：退出码 0`] : []),
        ...(output(result).includes(MARK) ? [`${name}：回显口令 ${output(result).slice(0, 300)}`] : []),
        ...(output(result).includes(backupKey) ? [`${name}：回显备份密钥`] : []),
        ...(named && !output(result).includes(entry.variable) ? [`${name}：未指出 ${entry.variable}`] : []),
      ]);
      expect(problems).toEqual([]);
    }, 240_000);
  }

  it('API 共用连接入口：驱动拒绝时异常对象（message / input / cause / stack）不含口令，只指出变量名', async () => {
    const error = await databaseFromEnv({ DATABASE_URL: `postgres://user:${MARK}@,h2/db` }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('DATABASE_URL');
    expect(inspect(error, { depth: 10, showHidden: true })).not.toContain(MARK);
  });
});

describe('AC-DEP-jia3 / 甲-4b：备份命令的输出和探针日志不含合成密钥', () => {
  it.each(Object.entries(BACKUP_ENTRIES))(
    '%s：执行命令并核对失败回执',
    async (_name, run) => {
      const folder = mkdtempSync(join(tmpdir(), 'ac-dep-backup-blackbox-'));
      try {
        await run(folder);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
    120_000,
  );
});

describe('AC-DEP-jia3 / P0-2：签名出现在响应的任何位置，带签名的脚本都不回显', () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  const secret = randomBytes(32).toString('hex');
  const sig = devIdentityHeaders(secret, userId)['x-dev-identity-signature']!;
  // 响应形状照真实后端：错误体 { error: { code, message, details } }，开租户 { tenant: {...}, admin: {...} }
  const responses: Record<string, { status: number; body: unknown; headers?: Record<string, string> }> = {
    字段名: { status: 200, body: { items: [], [sig]: 1 } },
    嵌套字段名与字段值: { status: 201, body: { tenant: { id: sig, [sig]: sig }, admin: { userId: sig } } },
    '顶层 id / status 取值': { status: 200, body: { id: sig, status: sig, revision: 1 } },
    错误码与错误消息: {
      status: 403,
      body: { error: { code: sig.toUpperCase(), message: sig, details: { [sig]: sig } } },
    },
    '响应头与 ETag': { status: 200, body: { items: [] }, headers: { etag: `"${sig}"`, 'x-echo': sig } },
    '响应体是 JSON 字符串': { status: 200, body: sig },
  };

  for (const [label, reply] of Object.entries(responses)) {
    it(`签名在${label}：两个脚本的标准输出、标准错误里都没有签名与主密钥`, async () => {
      const api = await startFakeApi(() => reply);
      try {
        const env = { API_BASE_URL: api.baseUrl, IDENTITY_USER_ID: userId, FIRST_OPERATOR_USER_ID: userId };
        for (const [name, args] of Object.entries(SIGNED)) {
          const text = output(await runNodeAsync(args, { ...env, DEV_IDENTITY_SECRET: secret })).toLowerCase();
          expect(text.includes(sig), `${name}：${text.slice(0, 300)}`).toBe(false);
          expect(text.includes(secret), name).toBe(false);
        }
      } finally {
        await api.close();
      }
    });
  }

  it('API_BASE_URL 里带合成口令（http://user:口令@主机）：两个脚本都不回显', async () => {
    const api = await startFakeApi(() => ({ status: 200, body: { items: [] } }));
    try {
      const base = api.baseUrl.replace('//', `//user:${MARK}@`);
      for (const [name, args] of Object.entries(SIGNED)) {
        const result = await runNodeAsync(args, {
          API_BASE_URL: base,
          IDENTITY_USER_ID: userId,
          FIRST_OPERATOR_USER_ID: userId,
          DEV_IDENTITY_SECRET: secret,
        });
        expect(result.status, name).toBe(1);
        expect(output(result), name).not.toContain(MARK);
      }
    } finally {
      await api.close();
    }
  });
});
