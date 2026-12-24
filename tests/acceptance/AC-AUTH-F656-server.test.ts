/** F656-04 / 05：子进程只收合成配置，PORT=0，由真实监听日志给出地址和端口。 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { devIdentityHeaders } from '../../apps/api/src/identity.js';
import { CURRENT_SCRYPT } from '../../apps/api/src/modules/auth/login-config.js';
import { PASSWORD, seedAccount } from './support/auth-login.js';
import { rowsOf } from './support/auth-s1a.js';
import { apiDir } from './support/jia3-deploy.js';

const key = () => randomBytes(32).toString('base64');
const secret = key();
const origin = 'https://login.example.com';
const probe = '/api/platform/command-failures';
const adminUrl = process.env.TEST_DATABASE_URL;

async function loginWindowDelay(databaseNow: () => Promise<number>) {
  const untilNextWindow = 900_000 - ((await databaseNow()) % 900_000);
  return untilNextWindow < 10_000 ? untilNextWindow + 1 : 0;
}

it('F656-04 仅按数据库时间选窗口，剩余 5 秒时等跨窗，窗口初直接发请求', async () => {
  const appClock = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    expect(await loginWindowDelay(async () => 895_000)).toBeGreaterThan(5000);
    appClock.mockReturnValue(899_999);
    expect(await loginWindowDelay(async () => 1)).toBe(0);
  } finally {
    appClock.mockRestore();
  }
});

describe.skipIf(!adminUrl)('F656-04 / 05 真 PG 真实 server.ts（PGlite 分片跳过）', () => {
  const testDb = useTestDb();

  async function withServer(env: NodeJS.ProcessEnv, check: (base: string) => Promise<void>) {
    const url = new URL(adminUrl!);
    const [row] = rowsOf<{ name: string }>(await testDb().db.execute(sql`SELECT current_database() AS name`));
    url.pathname = '/' + row!.name;
    const child = spawn(process.execPath, ['--conditions=@italent/source', '--import', 'tsx', 'src/server.ts'], {
      cwd: apiDir,
      env: { PATH: process.env.PATH, PORT: '0', DATABASE_URL: url.toString(), ...env },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => child.kill('SIGTERM'), 25000);
    try {
      for await (const line of lines) {
        if (!line.includes('api listening')) continue;
        const base = line.match(/http:\/\/\S+/)?.[0];
        expect(base).toBeDefined();
        await check(base!);
        return;
      }
      throw new Error('server.ts 未就绪即退出');
    } finally {
      clearTimeout(timer);
      lines.close();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    }
  }

  it.each([
    { NODE_ENV: 'production', HOST: undefined },
    { NODE_ENV: 'production', HOST: '::1' },
    { NODE_ENV: undefined, HOST: undefined },
    { NODE_ENV: 'staging', HOST: undefined },
  ])('F656-04 NODE_ENV=$NODE_ENV HOST=$HOST 监听、登录、平台探针与纯签名', async ({ NODE_ENV, HOST }) => {
    const pepper = randomBytes(32);
    const operator = await seedAccount(testDb().db, { context: 'operator', params: CURRENT_SCRYPT, key: pepper });
    const env = {
      NODE_ENV,
      HOST,
      TRUSTED_PROXY_CIDRS: 'none',
      PUBLIC_BASE_URL: origin,
      AUTH_PASSWORD_PEPPERS: 'v1:' + pepper.toString('base64'),
      AUTH_PASSWORD_PEPPER_CURRENT: 'v1',
      AUTH_THROTTLE_KEY: key(),
      SURVEY360_CREDENTIAL_KEYS: '1:' + key(),
      SURVEY360_CREDENTIAL_KEY_CURRENT: '1',
      SURVEY360_THROTTLE_KEY: key(),
      SURVEY360_OUTBOX_KEYS: 'k1:' + key(),
      SURVEY360_OUTBOX_KEY_CURRENT: 'k1',
    };
    await withServer(env, async (base) => {
      expect(new URL(base).hostname).toBe(HOST ? '[::1]' : '127.0.0.1');
      // 0271 将预留截在 15 分钟窗口末端，避免一次真实 KDF 跨窗导致合法的 LOGIN_BUSY。只发一次请求。
      const delay = await loginWindowDelay(async () => {
        const result = await testDb().db.execute(sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000) AS ms`);
        return Number(rowsOf<{ ms: string }>(result)[0]!.ms);
      });
      if (delay) await new Promise((done) => setTimeout(done, delay));
      const login = await fetch(base + '/api/auth/login', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ login: operator.login, password: PASSWORD }),
      });
      expect(login.status).toBe(200);
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
      expect(cookie.startsWith('__Host-italent_session=')).toBe(true);
      expect((await fetch(base + probe, { headers: { cookie } })).status).toBe(200);
      expect((await fetch(base + probe, { headers: devIdentityHeaders(secret, operator.id) })).status).toBe(401);
    });
  });

  it.each([undefined, '1'])('F656-05 开发子进程 DEV_IDENTITY_LOCAL=%s，验证签名、匿名与错签名', async (flag) => {
    const operator = await seedAccount(testDb().db, { context: 'operator' });
    const env = { NODE_ENV: 'development', HOST: '127.0.0.1', DEV_IDENTITY_SECRET: secret, DEV_IDENTITY_LOCAL: flag };
    await withServer(env, async (base) => {
      const status = async (headers = {}) => (await fetch(base + probe, { headers })).status;
      expect(await status()).toBe(401);
      expect(await status(devIdentityHeaders(key(), operator.id))).toBe(401);
      expect(await status(devIdentityHeaders(secret, operator.id))).toBe(flag ? 200 : 401);
    });
  });
});
