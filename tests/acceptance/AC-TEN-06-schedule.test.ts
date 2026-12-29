import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportTenantBackup, getTenant, sealBackup, sql, tenants, users, withPlatform } from '@italent/db';
import { createTestDb, useTestDb, withMigrationQuietLock } from '@italent/testkit';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { backupActiveTenants } from '../../apps/api/src/ops/tenant-backup-jobs.js';
import { runTenantDrill } from '../../apps/api/src/ops/tenant-restore-drill.js';
import {
  apiDir,
  connectedRoleIsRestricted,
  repoRoot,
  rowsOf,
  runNodeAsync,
  runPlatformCli,
} from './support/jia3-deploy.js';
import { provisioned, seedOperator } from './support/platform-api.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const appVersion = 'ac-ten-06-drill';
const businessValue = 'AC-TEN-06 合成组织';
const key = randomBytes(32);
const backupEnv = { BACKUP_ENCRYPTION_KEY: key.toString('base64'), APP_VERSION: appVersion };
const hookCanary = `fixture-${uniqueSuffix()}`;
const hookCliEnv = { ...backupEnv, JIA4B_UNREGISTERED_ENV: hookCanary };
const pg = process.env.TEST_DATABASE_URL;
const checkUrl = process.env.JIA4B_TEST_CHECK_URL;
const dayMs = 86_400_000;

let folder: string;
let liveUrl: string;
let tenantA: string;
let tenantB: string;
let tenantSuspended: string;
let tenantRestoring: string;
let userB: string;
let restricted = false;
let api: ReturnType<typeof tenantApi>;

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), 'ac-ten-06-schedule-'));
  const { db } = testDb();
  api = tenantApi(db, { authorize: undefined });
  const operator = await seedOperator(db);
  const admins = await withPlatform(db, (tx) =>
    tx
      .insert(users)
      .values([{ displayName: '演练甲' }, { displayName: '演练乙' }])
      .returning(),
  );
  const provision = (id: string) => provisioned(api, operator, { firstAdminUserId: id, exceptionAdminUserId: id });
  const a = await provision(admins[0]!.id);
  const b = await provision(admins[1]!.id);
  tenantA = a.tenant.id;
  tenantB = b.tenant.id;
  userB = admins[1]!.id;
  const other = await withPlatform(db, (tx) =>
    tx
      .insert(tenants)
      .values([
        { code: 'paused', name: '演练停用', status: 'suspended' },
        { code: 'restoring', name: '演练隔离', status: 'restoring' },
      ])
      .returning({ id: tenants.id }),
  );
  [tenantSuspended, tenantRestoring] = [other[0]!.id, other[1]!.id];
  const organization = await tenantApi(db).request('POST', '/api/tenant/org/organizations', {
    tenant: tenantA,
    user: admins[0]!.id,
    ifMatch: 0,
    body: { name: businessValue, establishedOn: '2026-01-01', parents: { admin: { parentId: tenantA } } },
  });
  expect(organization.status).toBe(201);
  if (pg) {
    restricted = await connectedRoleIsRestricted(db);
    liveUrl = await urlFor(db, pg);
  }
}, 120_000);

afterAll(() => rmSync(folder, { recursive: true, force: true }));

async function urlFor(db: ReturnType<typeof testDb>['db'], base: string) {
  const [row] = rowsOf<{ name: string }>(await db.execute(sql`SELECT current_database() AS name`));
  const url = new URL(base);
  url.pathname = `/${row!.name}`;
  return url.toString();
}

function executable(name: string, code: string) {
  const path = join(folder, name);
  writeFileSync(path, `#!/usr/bin/env node\n${code}\n`);
  chmodSync(path, 0o700);
  return path;
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

// 真实 CLI 继承合成值；上传、探针和检查程序的任一环境值带到它们就报错。
const rejectHookSecrets = `
const hookSecrets = ${JSON.stringify([hookCanary, backupEnv.BACKUP_ENCRYPTION_KEY])};
const containsHookSecret = text => hookSecrets.some(secret => text.includes(secret));
if (Object.values(process.env).some(containsHookSecret)) process.exit(2);
`;

function expectNoHookSecrets(text: string) {
  expect(text.includes(hookCanary)).toBe(false);
  expect(text.includes(backupEnv.BACKUP_ENCRYPTION_KEY)).toBe(false);
}

const commonEnvironment = ['HOME', 'LANG', 'PATH', 'TZ'];
const hookEnvironment = {
  upload: { TENANT_BACKUP_UPLOAD_CREDENTIALS_FILE: 'synthetic-upload-file' },
  probe: { DRILL_PROBE_CONFIG_FILE: 'synthetic-probe-file' },
  check: { DRILL_CHECK_CONNECTION_FILE: 'synthetic-check-file' },
};
const blockedEnvironment = [
  'DATABASE_URL',
  'APP_DATABASE_URL',
  'TARGET_DATABASE_URL',
  'DRILL_CHECK_DATABASE_URL',
  'BACKUP_ENCRYPTION_KEY',
  'SURVEY360_CREDENTIAL_KEYS',
  'SURVEY360_OUTBOX_KEYS',
  'SURVEY360_THROTTLE_KEY',
  'ONBOARDING_CODE_KEY',
  'EXIT_ACK_TOKEN_KEY',
  'TEST_DATABASE_URL',
  'JIA4B_UNREGISTERED_ENV',
];

async function captureHookEnvironments(seed: Record<string, string>) {
  const log = join(folder, `hooks-${uniqueSuffix()}.jsonl`);
  // macOS 为进程设置本地化标记。用空环境对照，只排除系统生成的同一值。
  const macEncoding =
    process.platform === 'darwin'
      ? spawnSync(process.execPath, ['-p', 'process.env.__CF_USER_TEXT_ENCODING ?? ""'], {
          env: {},
          encoding: 'utf8',
        }).stdout?.trim()
      : undefined;
  const hooks = Object.keys(hookEnvironment) as (keyof typeof hookEnvironment)[];
  const commands = Object.fromEntries(
    hooks.map((hook) => [
      hook,
      executable(
        hook + uniqueSuffix(),
        `
        const { appendFileSync } = require('node:fs');
        const keys = Object.keys(process.env).filter(
          k => !(k === '__CF_USER_TEXT_ENCODING' && process.env[k] === ${JSON.stringify(macEncoding)})
        ).sort();
        const values = Object.fromEntries(
          ${JSON.stringify(Object.keys(hookEnvironment[hook]))}.map(k => [k, process.env[k]])
        );
        appendFileSync(${JSON.stringify(log)}, JSON.stringify({ hook: ${JSON.stringify(hook)}, keys, values }) + '\\n');
        `,
      ),
    ]),
  );
  for (const name of commonEnvironment) vi.stubEnv(name, process.env[name] ?? '');
  for (const settings of Object.values(hookEnvironment)) {
    for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
  }
  for (const [name, value] of Object.entries(seed)) vi.stubEnv(name, value);
  try {
    const takenAt = new Date().toISOString();
    const exportFile = async () => ({ takenAt, checksum: 'synthetic-checksum' });
    const scheduled = await backupActiveTenants(testDb().db, exportFile, {
      directory: folder,
      upload: commands.upload!,
    });
    expect(scheduled.succeeded).toBe(2);
    const drill = await runTenantDrill(
      { tenantId: tenantA, witnessTenantId: tenantB, probeCommand: commands.probe!, verifyCommand: commands.check! },
      {
        exportFile,
        restore: async () => ({
          tenantId: tenantA,
          ok: true,
          startedAt: takenAt,
          verifiedAt: takenAt,
          dataAsOf: takenAt,
          codeVersion: appVersion,
          isolation: { ok: true, foreignRows: 0, tenants: 1, foreignUsers: 0, countMismatches: [] },
          attachments: { ok: true, checked: 0, missing: [], mismatched: [] },
          reconciliation: {
            changed: {},
            skipped: 0,
            republishedProcesses: 0,
            takenOver: 0,
            unknownEvents: 0,
            problems: [],
          },
        }),
        open: async () => ({ status: 'active', openedAt: takenAt, revision: 1 }),
      },
    );
    expect(drill.ok).toBe(true);
    const captures = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            hook: keyof typeof hookEnvironment;
            keys: string[];
            values: Record<string, string>;
          },
      );
    expect(captures.map(({ hook }) => hook)).toEqual(['upload', 'upload', 'probe', 'check', 'probe', 'probe']);
    return captures;
  } finally {
    vi.unstubAllEnvs();
  }
}

describe('AC-TEN-06-schedule 备份运维命令', { timeout: 120_000 }, () => {
  it('AC-TEN-06-hook-env 三个出口各自只继承用途白名单', async () => {
    const seed = Object.fromEntries(blockedEnvironment.map((key) => [key, 'synthetic-parent-only']));
    const captures = await captureHookEnvironments(seed);
    for (const { hook, keys, values } of captures) {
      const allowed = [...commonEnvironment, ...Object.keys(hookEnvironment[hook])].sort();
      expect
        .soft(
          keys.filter((key) => blockedEnvironment.includes(key)),
          hook,
        )
        .toEqual([]);
      expect
        .soft(
          keys.filter((key) => allowed.includes(key)),
          hook,
        )
        .toEqual(allowed);
      expect.soft(keys.length, hook).toBe(allowed.length);
      expect.soft(values, hook).toEqual(hookEnvironment[hook]);
    }
  });

  it('AC-TEN-06-hook-env 新增环境变量默认不会进入三个外部程序', async () => {
    const key = `JIA4B_FUTURE_${uniqueSuffix().replaceAll('-', '')}`;
    const captures = await captureHookEnvironments({ [key]: 'synthetic-future-value' });
    const inheritedBy = captures.filter(({ keys }) => keys.includes(key)).map(({ hook }) => hook);
    expect(inheritedBy).toEqual([]);
  });

  it('AC-TEN-06-inspect 只读解密清单，包含代码、迁移、行数与哈希，排除业务值和旧格式', async () => {
    const { db } = testDb();
    const backup = await exportTenantBackup(db, { tenantId: tenantA, codeVersion: appVersion }, cmd());
    expect(JSON.stringify(backup)).toContain(businessValue);
    const file = join(folder, 'inspect.itb');
    writeFileSync(file, sealBackup(backup, key));
    const inspect = () =>
      runPlatformCli(['inspect', '--in', file], {
        ...backupEnv,
        DATABASE_URL: 'ignored',
        TARGET_DATABASE_URL: 'ignored',
      });
    const result = inspect();
    expect(result.status, result.stderr).toBe(0);
    expect(parse(result.stdout)).toEqual({
      format: backup.manifest.format,
      formatVersion: backup.manifest.formatVersion,
      tenantId: tenantA,
      takenAt: backup.manifest.takenAt,
      codeVersion: appVersion,
      migration: backup.manifest.migration,
      rowCounts: backup.manifest.rowCounts,
      tableHashes: backup.manifest.tableHashes,
      checksum: backup.manifest.checksum,
    });
    expect(result.stdout).not.toContain(businessValue);
    expect(result.stdout).not.toContain('employeeId');

    const old = {
      ...backup,
      manifest: { ...backup.manifest, formatVersion: 1 as typeof backup.manifest.formatVersion },
    };
    writeFileSync(file, sealBackup(old, key));
    const rejected = inspect();
    expect(rejected.status).toBe(1);
    expect(rejected.stdout).toBe('');
    expect(rejected.stderr).toContain('不支持的备份格式（版本 1');
  });

  it.skipIf(!pg)('AC-TEN-06-schedule 逐个导出活跃租户，首个上传失败后继续，汇总非零', (ctx) => {
    if (!restricted) return ctx.skip();
    const first = [tenantA, tenantB].sort()[0]!;
    const log = join(folder, 'upload.log');
    const upload = executable(
      'upload',
      `
      ${rejectHookSecrets}
      const { appendFileSync, readFileSync } = require('node:fs');
      const [file, object] = process.argv.slice(2);
      const hidden = ['BACKUP_ENCRYPTION_KEY', 'DATABASE_URL', 'APP_DATABASE_URL'];
      if (hidden.some(name => process.env[name])) process.exit(2);
      if (readFileSync(file).subarray(0, 4).toString() !== 'ITB1') process.exit(3);
      appendFileSync(${JSON.stringify(log)}, object + '\\n');
      if (object.startsWith(${JSON.stringify(first)})) process.exit(4);
    `,
    );
    const result = runPlatformCli(['backup-all'], {
      ...hookCliEnv,
      DATABASE_URL: liveUrl,
      APP_DATABASE_URL: 'should-not-inherit',
      TENANT_BACKUP_UPLOAD_COMMAND: upload,
    });
    expectNoHookSecrets(result.stdout + result.stderr);
    expect(parse(result.stdout), result.stderr).toMatchObject({ total: 2, succeeded: 1, failed: 1 });
    expect(result.status).toBe(1);
    const uploadLog = readFileSync(log, 'utf8');
    expectNoHookSecrets(uploadLog);
    const objects = uploadLog.trim().split('\n');
    expect(objects.map((object) => object.split('/')[0])).toEqual([tenantA, tenantB].sort());
    expect(objects.every((object) => /\/\d{4}-\d{2}-\d{2}T\d{6}\.\d{3}Z\.itb$/.test(object))).toBe(true);
  });

  it.skipIf(!pg)('AC-TEN-06-retention 本地备份保留 29 天、清除 31 天，只处理受管文件', (ctx) => {
    if (!restricted) return ctx.skip();
    const root = join(folder, 'local');
    const suspended = join(root, tenantSuspended);
    mkdirSync(suspended, { recursive: true });
    const stamp = (days: number) => new Date(Date.now() - days * dayMs).toISOString().replaceAll(':', '') + '.itb';
    const recent = join(suspended, stamp(29));
    const expired = join(suspended, stamp(31));
    const unrelated = join(suspended, 'unrelated.itb');
    for (const path of [recent, expired, unrelated]) writeFileSync(path, '');
    const result = runPlatformCli(['backup-all'], {
      ...backupEnv,
      DATABASE_URL: liveUrl,
      TENANT_BACKUP_DIR: root,
      TENANT_BACKUP_UPLOAD_COMMAND: '',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(parse(result.stdout)).toMatchObject({ total: 2, succeeded: 2, failed: 0, removed: 1 });
    expect(existsSync(expired)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(join(root, tenantRestoring))).toBe(false);
    for (const id of [tenantA, tenantB]) expect(readdirSync(join(root, id))).toEqual([expect.stringMatching(/\.itb$/)]);
  });

  it.skipIf(!pg)('AC-TEN-06-drill 实际恢复串接，记录恢复时点、校验和 B 的三次业务访问', async (ctx) => {
    if (!restricted) return ctx.skip();
    const { result, checkedDuringIsolation } = await drill();
    expect(result).toMatchObject({
      ok: true,
      backupTakenAt: expect.any(String),
      assumedFailureAt: expect.any(String),
      startedAt: expect.any(String),
      verifiedAt: expect.any(String),
      openedAt: expect.any(String),
      rpoMs: expect.any(Number),
      rtoMs: expect.any(Number),
      isolation: { ok: true, foreignRows: 0, tenants: 1 },
      reconciliation: { problems: [] },
      witness: {
        tenantId: tenantB,
        available: true,
        samples: [
          { phase: 'before', ok: true },
          { phase: 'isolated', ok: true },
          { phase: 'opened', ok: true },
        ],
      },
    });
    expect(checkedDuringIsolation).toBe(true);
  });

  it.skipIf(!pg || !checkUrl)('AC-TEN-06-drill-deploy 执行真实 post-restore 部署检查后开放', async (ctx) => {
    if (!restricted) return ctx.skip();
    const { result, stdout } = await drill(checkUrl!);
    expect(result).toMatchObject({ ok: true, deploymentCheck: true });
    process.stdout.write(stdout);
  });

  it.skipIf(!pg)('AC-TEN-06-wal 明确给出归档检查结论和退出码', async () => {
    const [row] = rowsOf<{ mode: string; fresh: boolean }>(
      await testDb().db.execute(sql`
      SELECT current_setting('archive_mode') AS mode,
        COALESCE(clock_timestamp() - last_archived_time BETWEEN interval '0' AND interval '1 hour', false) AS fresh
      FROM pg_stat_archiver`),
    );
    const ok = ['on', 'always'].includes(row!.mode) && row!.fresh;
    const result = runPlatformCli(['check-wal'], { DATABASE_URL: liveUrl });
    expect(parse(result.stdout), result.stderr).toMatchObject({
      status: ok ? '满足' : '不满足',
      archiveMode: row!.mode,
    });
    expect(result.status).toBe(ok ? 0 : 1);
  });
});

function checkUrlForTarget(base: string, target: string): string {
  const url = new URL(base);
  url.pathname = new URL(target).pathname;
  return url.toString();
}

async function drill(check?: string) {
  const target = await createTestDb();
  const recordedPhases: string[] = [];
  let checkedDuringIsolation = false;
  const server = createServer(async (req, res) => {
    try {
      const phase = req.url?.split('/').at(-1);
      const status = (await getTenant(target.db, tenantA))?.status;
      if (phase === 'verify') {
        checkedDuringIsolation = status === 'restoring';
        return res.writeHead(checkedDuringIsolation ? 204 : 503).end();
      }
      const response = await api.request('GET', '/api/tenant/permission/admins', { tenant: tenantB, user: userB });
      const expected = { before: undefined, isolated: 'restoring', opened: 'active' }[phase ?? ''];
      if (!phase || response.status !== 200 || status !== expected) return res.writeHead(503).end();
      recordedPhases.push(phase);
      res.writeHead(204).end();
    } catch {
      res.writeHead(500).end();
    }
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('探针监听失败');
    const origin = `http://127.0.0.1:${addr.port}`;
    const useHttp = (path: string) => `
      fetch(${JSON.stringify(origin)} + '/' + (${path})).then(r => { process.exitCode = r.ok ? 0 : 1 });
    `;
    const probe = executable(
      'probe-b',
      `
      ${rejectHookSecrets}
      if (process.argv[2] !== ${JSON.stringify(tenantB)}) process.exit(2);
      ${useHttp('process.argv[3]')}
    `,
    );
    const targetUrl = await urlFor(target.db, pg!);
    const connectionFile = check ? join(folder, 'check-connection.json') : '';
    if (check) {
      writeFileSync(connectionFile, JSON.stringify({ databaseUrl: checkUrlForTarget(check, targetUrl) }), {
        mode: 0o600,
      });
    }
    const verify = executable(
      'verify-drill-target',
      check
        ? `
      ${rejectHookSecrets}
      const { spawnSync } = require('node:child_process');
      const { readFileSync } = require('node:fs');
      const { databaseUrl } = JSON.parse(readFileSync(process.env.DRILL_CHECK_CONNECTION_FILE, 'utf8'));
      const args = ['scripts/check-deploy-target.mjs', '--phase=post-restore', '--app-role=app'];
      const result = spawnSync(process.execPath, args,
        { cwd: ${JSON.stringify(repoRoot)}, env: { ...process.env, DATABASE_URL: databaseUrl } });
      if (containsHookSecret(String(result.stdout) + String(result.stderr))) process.exit(2);
      process.exitCode = result.status ?? 1;
    `
        : rejectHookSecrets + useHttp("'verify'"),
    );
    // drill 子进程内会恢复并开放；目标建库和探针启动均已结束。
    const result = await withMigrationQuietLock(() =>
      runNodeAsync(
        [
          '--conditions=@italent/source',
          '--import',
          'tsx',
          'src/ops/platform-cli.ts',
          'drill',
          '--tenant',
          tenantA,
          '--witness-tenant',
          tenantB,
          '--verify-command',
          verify,
          '--probe-command',
          probe,
        ],
        {
          ...hookCliEnv,
          DATABASE_URL: liveUrl,
          TARGET_DATABASE_URL: targetUrl,
          DRILL_CHECK_CONNECTION_FILE: connectionFile,
        },
        '',
        apiDir,
      ),
    );
    expectNoHookSecrets(result.stdout + result.stderr);
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(recordedPhases).toEqual(['before', 'isolated', 'opened']);
    expect(result.stdout).not.toContain(businessValue);
    return { result: parse(result.stdout), stdout: result.stdout, checkedDuringIsolation };
  } finally {
    server.close();
    await target.close();
  }
}
