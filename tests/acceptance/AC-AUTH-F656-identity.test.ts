/** B-01 §4.4、§7.1、§9：启动配置与两个身份入口。所有密钥均在测试内合成。 */
import { randomBytes } from 'node:crypto';
import { installTenantProbe, useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import { devIdentityHeaders, identityResolverFromEnv } from '../../apps/api/src/identity.js';
import { isSessionResolver } from '../../apps/api/src/modules/auth/session-resolver.js';
import { PROBE_POLICIES, probeRoutes } from './support/probe-routes.js';
import { makeOperator, member, newTenant, newUser } from './support/auth-s1a.js';

const testDb = useTestDb();
const key = () => randomBytes(32).toString('base64');
const auth = {
  AUTH_THROTTLE_KEY: key(),
  AUTH_PASSWORD_PEPPERS: 'v1:' + key(),
  AUTH_PASSWORD_PEPPER_CURRENT: 'v1',
  PUBLIC_BASE_URL: 'https://login.example.com',
};
const prod = { ...auth, NODE_ENV: 'production' };
const dev = { NODE_ENV: 'development', DEV_IDENTITY_SECRET: key() };
const local = { ...dev, DEV_IDENTITY_LOCAL: '1' };

function resolve(env: NodeJS.ProcessEnv) {
  return identityResolverFromEnv(env, testDb().db);
}

describe('F656-01 / F656-03 生产配置', () => {
  it.each(['DEV_IDENTITY_SECRET', 'DEV_IDENTITY_LOCAL'])('F656-01 配齐 AUTH 仍禁止设置 %s，包括空值', (name) => {
    for (const value of ['', '1', key()]) {
      const build = () => resolve({ ...prod, [name]: value });
      expect(build).toThrow(name);
      expect(build).not.toThrow(/未配置真实身份认证/);
    }
  });

  it('F656-03 一次列全开发变量、认证、对外地址与监听错误，不披露值', () => {
    const env = { ...local, NODE_ENV: 'production', PUBLIC_BASE_URL: 'http://bad.example.com', HOST: 'bad.host' };
    const build = () => resolve(env);
    for (const name of [
      'B-01',
      '未配置真实身份认证',
      ...Object.keys(auth),
      'DEV_IDENTITY_SECRET',
      'DEV_IDENTITY_LOCAL',
      'HOST',
    ])
      expect(build).toThrow(name);
    for (const value of [env.DEV_IDENTITY_SECRET, env.PUBLIC_BASE_URL, env.HOST]) expect(build).not.toThrow(value);
  });

  it.each([
    ['AUTH_PASSWORD_PEPPERS', 'v1:' + randomBytes(31).toString('base64')],
    ['AUTH_PASSWORD_PEPPERS', auth.AUTH_PASSWORD_PEPPERS + '!'],
    ['AUTH_PASSWORD_PEPPER_CURRENT', 'absent'],
    ['AUTH_THROTTLE_KEY', randomBytes(31).toString('base64')],
    ['AUTH_THROTTLE_KEY', auth.AUTH_THROTTLE_KEY + '!'],
    ['PUBLIC_BASE_URL', 'http://login.example.com'],
    ['PUBLIC_BASE_URL', 'https://'],
  ] as const)('F656-03 单项缺失或无效 %s 拒启', (name, invalid) => {
    for (const value of [undefined, invalid]) expect(() => resolve({ ...prod, [name]: value })).toThrow(name);
  });

  it.each([undefined, 'production', 'staging'])('F656-03 NODE_ENV=%s 配齐只返回会话解析器', (NODE_ENV) => {
    expect(isSessionResolver(resolve({ ...auth, NODE_ENV, HOST: '0.0.0.0' }))).toBe(true);
    expect(() => resolve({ ...auth, NODE_ENV, HOST: 'api.example.com' })).toThrow(/HOST/);
  });
});

describe('F656-01 / F656-02 租户和平台的真实中间件', () => {
  let signed: Record<string, string>;
  beforeAll(async () => {
    const { db } = testDb();
    await installTenantProbe(db);
    const user = await newUser(db);
    const tenant = await newTenant(db);
    await makeOperator(db, user.id);
    await member(db, tenant.id, user.id);
    signed = { ...devIdentityHeaders(dev.DEV_IDENTITY_SECRET, user.id), 'x-tenant-id': tenant.id };
  });

  async function statuses(env: NodeJS.ProcessEnv, peer?: string, extra: Record<string, string> = {}) {
    const app = createApp({
      db: testDb().db,
      identity: resolve(env),
      tenantRoutes: [probeRoutes],
      routePolicies: [PROBE_POLICIES],
    });
    const transport = peer ? { incoming: { socket: { remoteAddress: peer } } } : {};
    const results = [];
    for (const path of ['/api/tenant/probes', '/api/platform/command-failures']) {
      const result = await app.request(path, { headers: { ...signed, ...extra } }, transport);
      results.push(result.status);
    }
    return results;
  }

  it('F656-01 生产即使回环也拒绝纯签名', async () => {
    expect(await statuses(prod, '127.0.0.1')).toEqual([401, 401]);
  });

  it('F656-02 未开本地开关只装配开发会话，正确签名仍为 401', async () => {
    for (const env of [dev, { ...dev, DEV_IDENTITY_LOCAL: '0' }]) {
      expect(await statuses(env, '127.0.0.1')).toEqual([401, 401]);
      expect(isSessionResolver(resolve(env))).toBe(true);
    }
  });

  it.each(['0.0.0.0', '::', '192.0.2.3', 'not.localhost', ''])('F656-02 开启签名拒绝 HOST=%s', (HOST) => {
    expect(() => resolve({ ...local, HOST })).toThrow(/HOST/);
  });

  it('F656-02 开发缺密钥或不足 32 字符拒启', () => {
    for (const DEV_IDENTITY_SECRET of [undefined, 'x'.repeat(31)])
      expect(() => resolve({ ...local, DEV_IDENTITY_SECRET })).toThrow(/DEV_IDENTITY_SECRET/);
  });

  it.each(['127.0.0.1', '::1', 'localhost'])('F656-02 HOST=%s，套接字回环且无转发头才接受', async (HOST) => {
    expect(await statuses({ ...local, HOST }, HOST === '::1' ? '::1' : '127.0.0.1')).toEqual([200, 200]);
  });

  it.each(['X-Forwarded-For', 'Forwarded', 'Via'])('F656-02 回环带 %s 即使为空也拒绝', async (header) => {
    for (const value of ['127.0.0.1', ''])
      expect(await statuses(local, '127.0.0.1', { [header]: value })).toEqual([401, 401]);
  });

  it.each(['192.0.2.1', undefined])('F656-02 非回环或拿不到套接字对端 %s 拒绝', async (peer) => {
    expect(await statuses(local, peer)).toEqual([401, 401]);
  });
});
