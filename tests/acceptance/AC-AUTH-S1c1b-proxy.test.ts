/**
 * B-01 S1c-1b（设计 §7.4；§12.1 S1-07）：TRUSTED_PROXY_CIDRS 由 B-01 与 360 共用一套解析。
 * - 单值 none 视为空列表；none 与 CIDR 混填、非法 CIDR 拒绝启动；
 * - 360 保留既有缺省语义（未设置 = 空列表）；B-01 在 NODE_ENV=production 下未显式设置（未设置或空串）拒绝启动；
 * - 认证入口按实际套接字对端分桶、忽略外来转发头；配置可信网段后取最右一个非可信地址。
 * 启动检查用真实 server.ts 子进程（写法同 AC-DEMO-F025-production-guard）；分桶用 createApp 注入。
 * 360 入口的分桶（伪造转发头不改变限频身份）见 AC-360-F076-30-client-ip。直连下的代理漏配告警归 S4-05，本片不测。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterAll, describe, expect, it } from 'vitest';
import { parseCredentialConfig } from '../../apps/api/src/modules/survey360/credential-config.js';
import { appFor, PASSWORD, seedAccount } from './support/auth-login.js';
import { rowsOf } from './support/auth-s1a.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const apiDir = fileURLToPath(new URL('../../apps/api/', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'italent-s1c1b-proxy-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** 起真实 server.ts；外部环境里的同名变量一律去掉，只用本用例给的值。 */
function runServer(env: Record<string, string | undefined>) {
  const dir = join(scratch, `${uniqueSuffix()}.pglite`);
  const {
    DATABASE_URL: _url,
    DEV_IDENTITY_SECRET: _secret,
    TRUSTED_PROXY_CIDRS: _cidrs,
    PUBLIC_BASE_URL: _base,
    ...base
  } = process.env;
  const result = spawnSync(process.execPath, ['--conditions=@italent/source', '--import', 'tsx', 'src/server.ts'], {
    cwd: apiDir,
    env: { ...base, PORT: '0', LOCAL_PGLITE_DIR: dir, ...env },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { ...result, dir };
}

// 身份解析在代理配置检查之后：生产仍因 B-01 生产 resolver 未接入而拒启（S1c-2 换装），据此判断代理检查已通过
const IDENTITY_REFUSAL = '未配置真实身份认证';

describe('AC-AUTH-S1c1b-proxy（S1-07）：真实 server.ts 启动检查', () => {
  it.each([{}, { TRUSTED_PROXY_CIDRS: '' }, { TRUSTED_PROXY_CIDRS: '  ' }])(
    'NODE_ENV=production 未显式设置（%o）：拒绝启动，stderr 同时含 B-01 与 TRUSTED_PROXY_CIDRS，不建本地库',
    (extra) => {
      const result = runServer({ NODE_ENV: 'production', ...extra });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('B-01');
      expect(result.stderr).toContain('TRUSTED_PROXY_CIDRS');
      expect(result.stderr).not.toContain(IDENTITY_REFUSAL);
      expect(existsSync(result.dir)).toBe(false);
    },
    60_000,
  );

  // r2：拆分后全为空项的值与未设置同等对待，只有显式 none 才表示不信任任何代理
  it.each([' , ', ',', ' ,, '])(
    'NODE_ENV=production 设为 %j（只含分隔符）：拒绝启动，stderr 同时含 B-01 与 TRUSTED_PROXY_CIDRS，不建本地库',
    (value) => {
      const result = runServer({ NODE_ENV: 'production', TRUSTED_PROXY_CIDRS: value });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('B-01');
      expect(result.stderr).toContain('TRUSTED_PROXY_CIDRS');
      expect(result.stderr).not.toContain(IDENTITY_REFUSAL);
      expect(existsSync(result.dir)).toBe(false);
    },
    60_000,
  );

  it.each(['none, 10.0.0.0/8', '10.0.0.0/8,none', '10.0.0.0/8, bogus', '10.0.0.1'])(
    'NODE_ENV=production 设为 %j（none 混填 / 非法 CIDR）：拒绝启动，stderr 含 B-01 与 TRUSTED_PROXY_CIDRS',
    (value) => {
      const result = runServer({ NODE_ENV: 'production', TRUSTED_PROXY_CIDRS: value });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('B-01');
      expect(result.stderr).toContain('TRUSTED_PROXY_CIDRS');
      expect(result.stderr).not.toContain(IDENTITY_REFUSAL);
    },
    60_000,
  );

  it.each(['none', ' none ', '10.0.0.0/8, fd00::/8'])(
    'NODE_ENV=production 设为 %j：代理检查通过（带开发签名密钥也在身份解析处拒启）',
    (value) => {
      // 合成开发签名密钥（假值）：F025 场景不被代理校验提前截断，仍须命中后续身份拒启
      const env = { NODE_ENV: 'production', TRUSTED_PROXY_CIDRS: value, DEV_IDENTITY_SECRET: 'p'.repeat(32) };
      const result = runServer(env);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(IDENTITY_REFUSAL);
      expect(result.stderr).not.toContain('TRUSTED_PROXY_CIDRS');
    },
    60_000,
  );

  it('NODE_ENV=development 未设置：B-01 不要求显式声明（随后在开发身份密钥处拒启）', () => {
    const result = runServer({ NODE_ENV: 'development' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('DEV_IDENTITY_SECRET');
    expect(result.stderr).not.toContain('TRUSTED_PROXY_CIDRS');
    expect(existsSync(result.dir)).toBe(false);
  }, 60_000);
});

describe('AC-AUTH-S1c1b-proxy（S1-07）：360 共用解析并保留缺省语义', () => {
  const trusted = (value: string | undefined) =>
    parseCredentialConfig({ NODE_ENV: 'test', TRUSTED_PROXY_CIDRS: value }, { lenient: true }).trustedProxyCidrs;

  it('未设置 / 空串 = 空列表；单值 none = 空列表；CIDR 照旧解析', () => {
    expect(trusted(undefined)).toEqual([]);
    expect(trusted('')).toEqual([]);
    expect(trusted('none')).toEqual([]);
    expect(trusted(' none ')).toEqual([]);
    expect(trusted('10.0.0.0/8, fd00::/8')).toEqual(['10.0.0.0/8', 'fd00::/8']);
  });

  it('none 与 CIDR 混填、非法 CIDR：拒绝（作答凭据配置无效）', () => {
    for (const value of ['none,10.0.0.0/8', '10.0.0.0/8, none', 'bogus', '10.0.0.1']) {
      expect(() => trusted(value), value).toThrow(/作答凭据配置无效.*TRUSTED_PROXY_CIDRS/);
    }
  });
});

describe('AC-AUTH-S1c1b-proxy（S1-07）：B-01 登录按实际对端分桶', () => {
  const bucketOf = async (userId: string) => {
    const rows = rowsOf<{ bucket: string }>(
      await testDb().db.execute(sql`SELECT client_bucket AS bucket FROM auth_sessions
        WHERE user_id = ${userId}::uuid ORDER BY created_at DESC, id LIMIT 1`),
    );
    return rows[0]?.bucket;
  };

  async function loginFrom(trusted: readonly string[] | undefined, peer: string, forwardedFor?: string) {
    const { db } = testDb();
    const { app } = appFor(db, trusted === undefined ? {} : { trustedProxyCidrs: trusted });
    const account = await seedAccount(db);
    const headers: Record<string, string> = { 'content-type': 'application/json', origin: 'http://localhost' };
    if (forwardedFor) headers['x-forwarded-for'] = forwardedFor;
    const res = await app.request(
      '/api/auth/login',
      { method: 'POST', headers, body: JSON.stringify({ login: account.login, password: PASSWORD }) },
      { incoming: { socket: { remoteAddress: peer } } },
    );
    expect(res.status).toBe(200);
    return bucketOf(account.id);
  }

  it('未配置 / none（空列表）：忽略外来 X-Forwarded-For，按套接字对端分桶', async () => {
    expect(await loginFrom(undefined, '198.51.100.7', '203.0.113.9')).toBe('198.51.100.7');
    expect(await loginFrom([], '198.51.100.7', '203.0.113.9')).toBe('198.51.100.7');
    expect(await loginFrom([], '10.1.2.3', '203.0.113.9')).toBe('10.1.2.3');
  });

  it('配置可信网段：可信对端才读转发头，从右往左跳过可信地址取最右一个非可信地址', async () => {
    const trusted = ['10.0.0.0/8', 'fd00::/8'];
    expect(await loginFrom(trusted, '10.1.2.3', '198.51.100.20, 203.0.113.9, 10.9.9.9')).toBe('203.0.113.9');
    expect(await loginFrom(trusted, 'fd00::1', '2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    // 非可信对端：伪造的转发头不起作用
    expect(await loginFrom(trusted, '198.51.100.7', '203.0.113.9')).toBe('198.51.100.7');
  });
});
