/**
 * B-01 S1c-1b（设计 §7.2；§12.1 S1-13）：同源校验 requireSameOrigin，挂在 /api/*。
 * 作用对象：带会话 Cookie（生产名或开发名）的非安全方法，以及 /api/auth/* 下全部非安全方法（防登录 CSRF）。
 * 判定：有 Origin 必须等于允许来源；缺 Origin 时 Sec-Fetch-Site 须为 same-origin / none；都没有就拒绝。
 * 允许来源：生产为 PUBLIC_BASE_URL 的 origin（缺值一律拒绝），开发 / 测试为回环 origin。
 */
import { useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import { appFor, login, PASSWORD, seedAccount } from './support/auth-login.js';
import { observe } from './support/route-policy/probe.js';
import { seedTenantWithMember, tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();
afterEach(() => vi.unstubAllEnvs());

const MISMATCH = { status: 403, code: 'FORBIDDEN', reason: 'ORIGIN_MISMATCH' };
const EVIL = 'https://evil.example.com';
const DEV_COOKIE = 'italent_session=AAAA';
const PROD_COOKIE = '__Host-italent_session=AAAA';
// 一条仅成员即可调用的写接口（空请求体得 400）和一条读接口（成员 200），见 F-039 冻结基准
const WRITE = '/api/tenant/approval/matrices';
const READ = '/api/tenant/approval/todos';

async function memberApi() {
  const { db } = testDb();
  const api = tenantApi(db);
  const { tenant, user } = await seedTenantWithMember(db, 's1c1b-origin');
  const call = async (method: string, path: string, headers: Record<string, string> = {}) =>
    observe(
      await api.request(method, path, {
        tenant: tenant.id,
        user: user.id,
        headers,
        body: method === 'GET' ? undefined : {},
      }),
    );
  return call;
}

describe('AC-AUTH-S1c1b-origin（S1-13）：带会话 Cookie 的写请求', () => {
  it('Origin 不符 → 403 ORIGIN_MISMATCH；生产名与开发名 Cookie 都算；回环 Origin 放行', async () => {
    const call = await memberApi();
    const baseline = await call('POST', WRITE);
    expect(baseline).toMatchObject({ status: 400 });
    for (const cookie of [DEV_COOKIE, PROD_COOKIE, `theme=dark; ${DEV_COOKIE}`]) {
      expect(await call('POST', WRITE, { cookie, origin: EVIL })).toEqual(MISMATCH);
      expect(await call('POST', WRITE, { cookie, origin: 'http://localhost.evil.example.com' })).toEqual(MISMATCH);
      expect(await call('POST', WRITE, { cookie, origin: 'null' })).toEqual(MISMATCH);
    }
    for (const origin of ['http://localhost', 'http://127.0.0.1:5173', 'http://[::1]:3000']) {
      expect(await call('POST', WRITE, { cookie: DEV_COOKIE, origin })).toEqual(baseline);
    }
  });

  it('缺 Origin：Sec-Fetch-Site 为 cross-site / same-site → 403；same-origin / none 放行；两个头都没有 → 403', async () => {
    const call = await memberApi();
    const baseline = await call('POST', WRITE);
    for (const site of ['cross-site', 'same-site']) {
      expect(await call('POST', WRITE, { cookie: DEV_COOKIE, 'sec-fetch-site': site })).toEqual(MISMATCH);
    }
    for (const site of ['same-origin', 'none']) {
      expect(await call('POST', WRITE, { cookie: DEV_COOKIE, 'sec-fetch-site': site })).toEqual(baseline);
    }
    expect(await call('POST', WRITE, { cookie: DEV_COOKIE })).toEqual(MISMATCH);
    // Origin 优先：Origin 不符时 Sec-Fetch-Site 写 same-origin 也不放行
    expect(await call('POST', WRITE, { cookie: DEV_COOKIE, origin: EVIL, 'sec-fetch-site': 'same-origin' })).toEqual(
      MISMATCH,
    );
  });

  it('只带开发签名头、不带 Cookie 的写请求不受影响；GET 带 Cookie 与外来 Origin 也不受影响', async () => {
    const call = await memberApi();
    const baseline = await call('POST', WRITE);
    expect(await call('POST', WRITE, { origin: EVIL })).toEqual(baseline);
    expect(await call('POST', WRITE, { 'sec-fetch-site': 'cross-site' })).toEqual(baseline);
    const read = await call('GET', READ);
    expect(read).toEqual({ status: 200 });
    expect(await call('GET', READ, { cookie: DEV_COOKIE, origin: EVIL })).toEqual(read);
    expect(await call('GET', READ, { cookie: DEV_COOKIE })).toEqual(read);
  });
});

describe('AC-AUTH-S1c1b-origin（S1-13）：登录同样校验（不带 Cookie 也校验）', () => {
  const post = (app: ReturnType<typeof appFor>['app'], body: unknown, headers: Record<string, string>) =>
    app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  it('Origin 不符、cross-site、两个头都没有 → 403 且不签发会话；同源 Origin / same-origin → 正常登录', async () => {
    const { db } = testDb();
    const { app } = appFor(db);
    const account = await seedAccount(db);
    const body = { login: account.login, password: PASSWORD };
    const refused: Record<string, string>[] = [{ origin: EVIL }, { 'sec-fetch-site': 'cross-site' }, {}];
    for (const headers of refused) {
      const res = await post(app, body, headers);
      expect(await observe(res)).toEqual(MISMATCH);
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    expect((await post(app, body, { origin: 'http://localhost' })).status).toBe(200);
    expect((await post(app, body, { 'sec-fetch-site': 'same-origin' })).status).toBe(200);
    // 夹具 login() 统一补同源 Origin
    expect((await login(app, body)).status).toBe(200);
  });
});

describe('AC-AUTH-S1c1b-origin（S1-13）：生产允许来源取 PUBLIC_BASE_URL 的 origin', () => {
  // 不接数据库：通过同源校验的登录请求得 503（服务未就绪），被拒的得 403
  const post = (deps: { publicBaseUrl?: string }, headers: Record<string, string>) => {
    vi.stubEnv('NODE_ENV', 'production');
    const app = createApp(deps);
    const init = { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' };
    return Promise.resolve(app.request('/api/auth/login', init)).then(observe);
  };
  const PASSED = { status: 503, code: 'SERVICE_UNAVAILABLE' };

  it('PUBLIC_BASE_URL 带路径时取其 origin：同 origin 放行，回环与其他 origin 拒绝', async () => {
    const deps = { publicBaseUrl: 'https://hr.example.com/portal/' };
    expect(await post(deps, { origin: 'https://hr.example.com' })).toEqual(PASSED);
    expect(await post(deps, { 'sec-fetch-site': 'same-origin' })).toEqual(PASSED);
    expect(await post(deps, { origin: 'https://hr.example.com:8443' })).toEqual(MISMATCH);
    expect(await post(deps, { origin: 'http://hr.example.com' })).toEqual(MISMATCH);
    expect(await post(deps, { origin: 'http://localhost' })).toEqual(MISMATCH);
  });

  it('生产缺 PUBLIC_BASE_URL 或值不是网址：一律拒绝（fail-closed）', async () => {
    for (const deps of [{}, { publicBaseUrl: '' }, { publicBaseUrl: 'not a url' }]) {
      expect(await post(deps, { origin: 'http://localhost' })).toEqual(MISMATCH);
      expect(await post(deps, { 'sec-fetch-site': 'same-origin' })).toEqual(MISMATCH);
    }
  });
});
