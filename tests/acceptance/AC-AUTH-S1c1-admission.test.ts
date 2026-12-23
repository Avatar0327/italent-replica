/** B-01 S1c-1a（S1-02，设计 §5.5.1）：会话调租户接口成员 200、非成员 403、租户暂停 403；运营调平台 200、非运营 403。 */
import { getTenant, setTenantStatus } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { seedAccount } from './support/auth-login.js';
import { member, newTenant } from './support/auth-s1a.js';
import { sessionApp } from './support/auth-session.js';
import { cmd, errorCode } from './support/tenant-api.js';

const testDb = useTestDb();

describe('AC-AUTH-S1c1-admission（S1-02）：会话准入沿用现有 401 / 403 形状', () => {
  it('租户接口：成员 200；非成员 403 TENANT_NOT_MEMBER；租户暂停 403 TENANT_UNAVAILABLE；缺租户头 400；无 Cookie 401', async () => {
    const { db } = testDb();
    const api = await sessionApp(db);
    const user = await seedAccount(db);
    const token = await api.signIn(user.login);
    const own = await newTenant(db);
    await member(db, own.id, user.id);
    const stranger = await newTenant(db);

    expect((await api.probe(token, own.id)).status).toBe(200);
    const foreign = await api.probe(token, stranger.id);
    expect([foreign.status, await errorCode(foreign)]).toEqual([403, 'TENANT_NOT_MEMBER']);
    const missing = await api.send('/api/tenant/probes', { token });
    expect([missing.status, await errorCode(missing)]).toEqual([400, 'TENANT_CONTEXT_REQUIRED']);
    const anonymous = await api.send('/api/tenant/probes', { tenant: own.id });
    expect([anonymous.status, await errorCode(anonymous)]).toEqual([401, 'UNAUTHENTICATED']);

    const expectedRevision = (await getTenant(db, own.id))!.revision;
    await setTenantStatus(db, { tenantId: own.id, status: 'suspended', expectedRevision }, cmd());
    const paused = await api.probe(token, own.id);
    expect([paused.status, await errorCode(paused)]).toEqual([403, 'TENANT_UNAVAILABLE']);
  });

  it('会话无效优先 401：伪造令牌、畸形 Cookie 对成员租户与非成员租户都 401，不泄露租户是否存在', async () => {
    const { db } = testDb();
    const api = await sessionApp(db);
    const user = await seedAccount(db);
    const own = await newTenant(db);
    await member(db, own.id, user.id);
    for (const token of ['A'.repeat(43), 'not-a-token', '']) {
      for (const tenant of [own.id, (await newTenant(db)).id]) {
        const res = await api.probe(token, tenant);
        expect([res.status, await errorCode(res)]).toEqual([401, 'UNAUTHENTICATED']);
      }
    }
  });

  it('平台接口：有效运营 200；非运营 403 PLATFORM_OPERATOR_REQUIRED；无 Cookie 401', async () => {
    const { db } = testDb();
    const api = await sessionApp(db);
    const operator = await seedAccount(db, { context: 'operator' });
    const plain = await seedAccount(db);
    const target = await newTenant(db);

    expect((await api.platform(await api.signIn(operator.login), target.id)).status).toBe(200);
    const denied = await api.platform(await api.signIn(plain.login), target.id);
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: { details?: { reason?: string } } }).error.details?.reason).toBe(
      'PLATFORM_OPERATOR_REQUIRED',
    );
    const anonymous = await api.send(`/api/platform/tenants/${target.id}`);
    expect([anonymous.status, await errorCode(anonymous)]).toEqual([401, 'UNAUTHENTICATED']);
  });

  it('开发模式同样可用：Cookie 名为 italent_session，成员 200', async () => {
    const { db } = testDb();
    const api = await sessionApp(db, { production: false });
    const user = await seedAccount(db);
    const own = await newTenant(db);
    await member(db, own.id, user.id);
    expect(api.name).toBe('italent_session');
    expect((await api.probe(await api.signIn(user.login), own.id)).status).toBe(200);
  });
});
