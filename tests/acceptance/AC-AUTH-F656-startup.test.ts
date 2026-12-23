/** B-01 §9：从真实进程观察拒启顺序、回环监听和 Vite 的上游请求。 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { preview, resolveConfig } from 'vite';
import { expect, it } from 'vitest';
import { apiDir } from './support/jia3-deploy.js';

const root = fileURLToPath(new URL('../../apps/web/', import.meta.url));
const key = () => randomBytes(32).toString('base64');
const production = {
  NODE_ENV: 'production',
  TRUSTED_PROXY_CIDRS: 'none',
  PUBLIC_BASE_URL: 'https://login.example.com',
  AUTH_PASSWORD_PEPPERS: 'v1:' + key(),
  AUTH_PASSWORD_PEPPER_CURRENT: 'v1',
  AUTH_THROTTLE_KEY: key(),
  SURVEY360_CREDENTIAL_KEYS: '1:' + key(),
  SURVEY360_CREDENTIAL_KEY_CURRENT: '1',
  SURVEY360_THROTTLE_KEY: key(),
  SURVEY360_OUTBOX_KEYS: 'k1:' + key(),
  SURVEY360_OUTBOX_KEY_CURRENT: 'k1',
};

async function start(env: NodeJS.ProcessEnv, preload: string[] = []) {
  const args = ['--conditions=@italent/source', ...preload, '--import', 'tsx', 'src/server.ts'];
  const child = spawn(process.execPath, args, {
    cwd: apiDir,
    env: { PATH: process.env.PATH, PORT: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 25_000,
  });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    if (stdout.includes('api listening')) child.kill('SIGTERM');
  });
  const [code] = await once(child, 'close');
  return { code, stdout, stderr };
}

it('F656-02 API 开启开发签名时 localhost 不经过系统解析，实际监听 IPv4 回环', async () => {
  // 只让子进程的 localhost 查询失败，避免依赖或修改宿主机的 hosts。
  const block = `
    import dns from 'node:dns';
    const lookup = dns.lookup;
    dns.lookup = (host, ...rest) => {
      if (host === 'localhost') throw new Error('unexpected localhost lookup');
      return lookup(host, ...rest);
    };`;
  const env = { NODE_ENV: 'test', HOST: 'localhost', DEV_IDENTITY_LOCAL: '1', DEV_IDENTITY_SECRET: key() };
  const result = await start(env, ['--import', 'data:text/javascript,' + encodeURIComponent(block)]);
  expect(result.stderr).not.toContain('unexpected localhost lookup');
  expect(result.stdout).toMatch(/api listening on http:\/\/127\.0\.0\.1:\d+/);
});

it('F656-02 Vite 代签将命令行 localhost 覆盖值固定为回环字面量', async () => {
  const config = await resolveConfig({ root, server: { host: 'localhost' } }, 'serve', 'development', 'development');
  expect(config.server.host).toBe('127.0.0.1');
});

it.each(['production', undefined, 'staging'])('F656-03 NODE_ENV=%s 缺 DATABASE_URL 在监听前退出', async (NODE_ENV) => {
  const result = await start({ ...production, NODE_ENV });
  expect(result.stdout).not.toContain('api listening');
  expect(result.code).toBe(1);
  expect(result.stderr).toMatch(/Error: .*DATABASE_URL/);
  expect(result.stderr).not.toMatch(/AUTH_|TRUSTED_PROXY_CIDRS|SURVEY360_/);
});

it('F656-03 双重无效配置先报认证错误，不能初始化数据库', async () => {
  const result = await start({ ...production, AUTH_THROTTLE_KEY: 'invalid-key', DATABASE_URL: 'invalid-db' });
  expect(result.stdout).not.toContain('api listening');
  expect(result.code).toBe(1);
  expect(result.stderr).toMatch(/B-01.*AUTH_THROTTLE_KEY/);
  expect(result.stderr).not.toMatch(/DATABASE_URL|invalid-db|invalid-key/);
});

it('F656-02 真实 preview 代理剥离两个开发身份头后再转发', async () => {
  const upstream = createServer((req, res) => {
    res.end(
      JSON.stringify({
        user: 'x-dev-user-id' in req.headers,
        signature: 'x-dev-identity-signature' in req.headers,
        probe: req.headers['x-probe'],
      }),
    );
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  try {
    // 仅替换上游地址，保留 apps/web/vite.config.ts 的真实代理回调。
    const target = 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port;
    const server = await preview({ root, preview: { port: 0, host: '127.0.0.1', proxy: { '/api': { target } } } });
    try {
      const port = (server.httpServer.address() as AddressInfo).port;
      const response = await fetch('http://127.0.0.1:' + port + '/api/probe', {
        headers: { 'x-dev-user-id': 'synthetic', 'x-dev-identity-signature': key(), 'x-probe': 'forward' },
      });
      expect(await response.json()).toEqual({ user: false, signature: false, probe: 'forward' });
    } finally {
      await server.close();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
