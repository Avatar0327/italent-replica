import { describe, expect, it } from 'vitest';
import { createDevIdentityResolver, devIdentityHeaders, identityResolverFromEnv } from './identity.js';

const secret = 'x'.repeat(32);
const userId = '00000000-0000-4000-8000-0000000000a1';

function requestWith(headers: Record<string, string>): Request {
  return new Request('http://test.local/api/tenant/settings/x', { headers });
}

describe('身份解析（B-01 之前的开发实现）', () => {
  it('签名正确时解析出用户；签名被篡改、换了用户或缺头时返回 null', async () => {
    const resolver = createDevIdentityResolver({ secret, nodeEnv: 'test' });
    const headers = devIdentityHeaders(secret, userId);
    expect(await resolver.resolve(requestWith(headers))).toBe(userId);

    const otherUser = '00000000-0000-4000-8000-0000000000b2';
    expect(await resolver.resolve(requestWith({ ...headers, 'x-dev-user-id': otherUser }))).toBeNull();
    expect(await resolver.resolve(requestWith({ ...headers, 'x-dev-identity-signature': 'ab' }))).toBeNull();
    expect(await resolver.resolve(requestWith({ 'x-dev-user-id': userId }))).toBeNull();
  });

  it('非 test / development 环境不允许构造开发实现', () => {
    expect(() => createDevIdentityResolver({ secret, nodeEnv: 'production' })).toThrow();
    expect(() => createDevIdentityResolver({ secret: 'short', nodeEnv: 'test' })).toThrow();
  });

  it('生产或缺省模式缺 AUTH 配置拒启，配齐返回会话解析器', () => {
    const config = {
      PUBLIC_BASE_URL: 'https://login.example.com',
      AUTH_PASSWORD_PEPPERS: 'v1:' + Buffer.alloc(32, 1).toString('base64'),
      AUTH_PASSWORD_PEPPER_CURRENT: 'v1',
      AUTH_THROTTLE_KEY: Buffer.alloc(32, 2).toString('base64'),
    };
    for (const env of [{ NODE_ENV: 'production' }, {}]) {
      expect(() => identityResolverFromEnv(env)).toThrow(/B-01.*AUTH_PASSWORD_PEPPERS/);
      const db = {} as NonNullable<Parameters<typeof identityResolverFromEnv>[1]>;
      expect(identityResolverFromEnv({ ...env, ...config }, db)).toHaveProperty('session', expect.any(Function));
    }
    expect(() => identityResolverFromEnv({ NODE_ENV: 'development' })).toThrow(/DEV_IDENTITY_SECRET/);
    expect(identityResolverFromEnv({ NODE_ENV: 'development', DEV_IDENTITY_SECRET: secret })).toBeDefined();
  });
});
