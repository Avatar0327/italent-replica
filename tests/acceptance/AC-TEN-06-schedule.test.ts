import { execFile } from 'node:child_process';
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
import { createTestDb, useTestDb } from '@italent/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiDir, connectedRoleIsRestricted, repoRoot, rowsOf, runPlatformCli } from './support/jia3-deploy.js';
import { provisioned, seedOperator } from './support/platform-api.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();
const appVersion = 'ac-ten-06-drill';
const businessValue = 'AC-TEN-06 合成组织';
const key = randomBytes(32);
const backupEnv = { BACKUP_ENCRYPTION_KEY: key.toString('base64'), APP_VERSION: appVersion };
const pg = process.env.TEST_DATABASE_URL;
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

describe('AC-TEN-06-schedule 备份运维命令', { timeout: 120_000 }, () => {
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
    const upload = executable(
      'upload',
      `
      const { appendFileSync, readFileSync } = require('node:fs');
      const [file, object] = process.argv.slice(2);
      if (process.env.BACKUP_ENCRYPTION_KEY || process.env.DATABASE_URL) process.exit(2);
      if (readFileSync(file).subarray(0, 4).toString() !== 'ITB1') process.exit(3);
      appendFileSync(process.env.DRILL_TEST_UPLOAD_LOG, object + '\\n');
      if (object.startsWith(process.env.DRILL_TEST_FAIL_TENANT)) process.exit(4);
    `,
    );
    const log = join(folder, 'upload.log');
    const result = runPlatformCli(['backup-all'], {
      ...backupEnv,
      DATABASE_URL: liveUrl,
      TENANT_BACKUP_UPLOAD_COMMAND: upload,
      DRILL_TEST_UPLOAD_LOG: log,
      DRILL_TEST_FAIL_TENANT: first,
    });
    expect(parse(result.stdout), result.stderr).toMatchObject({ total: 2, succeeded: 1, failed: 1 });
    expect(result.status).toBe(1);
    const objects = readFileSync(log, 'utf8').trim().split('\n');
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

  it.skipIf(!pg)('AC-TEN-06-drill 实际导出、恢复、部署检查、开放并记录三次 B 租户访问', async (ctx) => {
    if (!restricted) return ctx.skip();
    const target = await createTestDb();
    const recordedPhases: string[] = [];
    const server = createServer(async (req, res) => {
      try {
        const phase = req.url?.split('/').at(-1);
        const response = await api.request('GET', '/api/tenant/permission/admins', { tenant: tenantB, user: userB });
        const expected = { before: undefined, isolated: 'restoring', opened: 'active' }[phase ?? ''];
        const status = (await getTenant(target.db, tenantA))?.status;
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
      const probe = executable(
        'probe-b',
        `
        if (process.argv[2] !== process.env.DRILL_TEST_TENANT_B) process.exit(2);
        fetch(process.env.DRILL_TEST_B_ORIGIN + '/' + process.argv[3]).then(r => { process.exitCode = r.ok ? 0 : 1 });
      `,
      );
      const verify = executable(
        'verify-drill-target',
        `
        const { spawnSync } = require('node:child_process');
        const db = process.env.DRILL_TEST_CHECK_URL;
        if (db) {
          const r = spawnSync(process.execPath, ['scripts/check-deploy-target.mjs', '--phase=post-restore', '--app-role=app'],
            { cwd: process.env.DRILL_TEST_REPO, env: { ...process.env, DATABASE_URL: db } });
          process.exitCode = r.status ?? 1;
        }
      `,
      );
      const targetUrl = await urlFor(target.db, pg!);
      const check = process.env.JIA4B_TEST_CHECK_URL;
      const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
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
            cwd: apiDir,
            env: {
              ...process.env,
              ...backupEnv,
              DATABASE_URL: liveUrl,
              TARGET_DATABASE_URL: targetUrl,
              DRILL_TEST_TENANT_B: tenantB,
              DRILL_TEST_B_ORIGIN: `http://127.0.0.1:${addr.port}`,
              DRILL_TEST_CHECK_URL: check ? checkUrlForTarget(check, targetUrl) : '',
              DRILL_TEST_REPO: repoRoot,
            },
          },
          (err, stdout, stderr) => resolve({ status: err ? Number(err.code) : 0, stdout, stderr }),
        );
      });
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(parse(result.stdout)).toMatchObject({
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
        deploymentCheck: true,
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
      expect(recordedPhases).toEqual(['before', 'isolated', 'opened']);
      expect(result.stdout).not.toContain(businessValue);
      if (check) process.stdout.write(result.stdout);
    } finally {
      server.close();
      await target.close();
    }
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
