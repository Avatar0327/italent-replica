import { auditEvents, commandLedger, sql, withTenant } from '@italent/db';
import { afterEach, expect, it, vi } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import {
  DAY,
  json,
  START,
  world,
  type Code,
  type Explanation,
  type Preview,
  type Receipt,
} from './AC-EN-BE16-10-support.js';

afterEach(() => vi.restoreAllMocks());

const available = async (w: Awaited<ReturnType<typeof world>>, purpose: string, token: string) =>
  json<Explanation>(await w.explain(purpose, token), 200).then((body) => body.available);
const codes = async (w: Awaited<ReturnType<typeof world>>, query = '') =>
  (await json<{ items: Code[] }>(await w.request('GET', '/codes' + query), 200)).items;

it('AC-EN-BE16-10 采集码每租户一个且长期有效，回执只有四个字段，列表不含令牌或链接', async () => {
  const w = await world('ZZ_BE16_CODE_COLLECT', { now: new Date(START) });
  await json(
    await w.request('POST', '/codes', { ifMatch: 0, body: { purpose: 'collection_shared', validityDays: 30 } }),
    400,
  );
  await json(await w.request('POST', '/codes', { ifMatch: 0, body: { purpose: 'unknown' } }), 400);
  const created = await w.issue({ purpose: 'collection_shared' });
  expect(Object.keys(created).sort()).toEqual(['expiresAt', 'id', 'revision', 'status']);
  expect(created).toMatchObject({ revision: 1, status: 'active', expiresAt: null });
  await json(await w.request('POST', '/codes', { ifMatch: 0, body: { purpose: 'collection_shared' } }), 409);
  const [listed, ...rest] = await codes(w, '?purpose=collection_shared');
  expect(rest).toHaveLength(0);
  expect(listed).toMatchObject({ id: created.id, purpose: 'collection_shared', status: 'active', version: 1 });
  expect(JSON.stringify(listed)).not.toMatch(/token|link|secret|digest|sealed/i);
  w.clock.now = new Date(START.getTime() + 5 * 365 * DAY);
  expect((await codes(w))[0]).toMatchObject({ id: created.id, status: 'active' });
  expect(await available(w, 'collection_shared', await w.tokenOf(created.id))).toBe(true);
});

it('AC-EN-BE16-10 添加码默认取方案 30 天、最长 365 天，有效期受方案约束，重置后旧码即失效', async () => {
  const w = await world('ZZ_BE16_CODE_ADD', { now: new Date(START) });
  const scheme = await w.scheme('ZZ_BE16_SCHEME');
  await json(await w.request('POST', '/codes', { ifMatch: 0, body: { purpose: 'add_pending' } }), 400);
  await json(
    await w.request('POST', '/codes', {
      ifMatch: 0,
      body: { purpose: 'add_pending', schemeId: scheme.id, validityDays: 31 },
    }),
    400,
  );
  const created = await w.issue({ purpose: 'add_pending', schemeId: scheme.id });
  expect(new Date(created.expiresAt!).getTime()).toBe(START.getTime() + 30 * DAY);
  const oldToken = await w.tokenOf(created.id);
  expect(await available(w, 'add_pending', oldToken)).toBe(true);
  await json(await w.request('POST', `/codes/${created.id}/reset`, { ifMatch: 9, body: {} }), 409);
  const reset = await json<Receipt>(
    await w.request('POST', `/codes/${created.id}/reset`, { ifMatch: 1, body: { validityDays: 7 } }),
    200,
  );
  expect(reset.id).not.toBe(created.id);
  expect(new Date(reset.expiresAt!).getTime()).toBe(START.getTime() + 7 * DAY);
  const items = await codes(w, '?purpose=add_pending');
  expect(items.map(({ id, status, version }) => ({ id, status, version }))).toEqual(
    expect.arrayContaining([
      { id: created.id, status: 'revoked', version: 1 },
      { id: reset.id, status: 'active', version: 2 },
    ]),
  );
  expect(await available(w, 'add_pending', oldToken)).toBe(false);
  await json(await w.request('GET', `/codes/${created.id}/preview`), 409);
  expect(await available(w, 'add_pending', await w.tokenOf(reset.id))).toBe(true);
  const long = await w.scheme('ZZ_BE16_LONG', { validityDays: 365 });
  // 省略有效期取 min(30, 方案上限)；显式给 365 才是一年（P2-2）。
  const dflt = await w.issue({ purpose: 'add_pending', schemeId: long.id });
  expect(new Date(dflt.expiresAt!).getTime()).toBe(START.getTime() + 30 * DAY);
  const year = await json<Receipt>(
    await w.request('POST', `/codes/${dflt.id}/reset`, { ifMatch: dflt.revision, body: { validityDays: 365 } }),
    200,
  );
  expect(new Date(year.expiresAt!).getTime()).toBe(START.getTime() + 365 * DAY);
});

it('AC-EN-BE16-10 两用途互拒：采集码不能走添加说明，添加码不能走采集说明，令牌被改动同样不可用', async () => {
  const w = await world('ZZ_BE16_CODE_PURPOSE', { now: new Date(START) });
  const scheme = await w.scheme('ZZ_BE16_SCHEME');
  const collection = await w.tokenOf((await w.issue({ purpose: 'collection_shared' })).id);
  const add = await w.tokenOf((await w.issue({ purpose: 'add_pending', schemeId: scheme.id })).id);
  expect(await available(w, 'collection_shared', collection)).toBe(true);
  expect(await available(w, 'add_pending', add)).toBe(true);
  expect(await available(w, 'add_pending', collection)).toBe(false);
  expect(await available(w, 'collection_shared', add)).toBe(false);
  expect(await available(w, 'add_pending', add.slice(0, -1) + (add.endsWith('A') ? 'B' : 'A'))).toBe(false);
  expect(await available(w, 'add_pending', (add[0] === 'A' ? 'B' : 'A') + add.slice(1))).toBe(false);
  expect((await w.explain('collection_shared', 'not-a-token')).status).toBe(200);
  // 非法用途与其他失败同一个「不可用」应答（P2-4）。
  const bad = await w.explain('other', add);
  expect(bad.status).toBe(200);
  expect(await bad.json()).toMatchObject({ available: false });
});

it('AC-EN-BE16-10 预览权限独立于签发：只有分享权可预览，只有管理权可列表与签发，响应不缓存', async () => {
  const w = await world('ZZ_BE16_CODE_PREVIEW', { now: new Date(START) });
  const created = await w.issue({ purpose: 'collection_shared' });
  const response = await w.request('GET', `/codes/${created.id}/preview`);
  expect(response.headers.get('cache-control')).toMatch(/no-store/);
  const preview = await json<Preview>(response, 200);
  expect(preview).toMatchObject({ purpose: 'collection_shared', expiresAt: null });
  expect(preview.link).toMatch(/^\/onboarding\/code#[\w.-]+$/);
  expect(preview.qrPayload).toBe(preview.link);
  w.rights.qrShare = false;
  await json(await w.request('GET', `/codes/${created.id}/preview`), 403);
  expect((await w.request('GET', '/codes')).status).toBe(200);
  w.rights.qrShare = true;
  w.rights.qrManage = false;
  await json(await w.request('GET', '/codes'), 403);
  await json(await w.request('POST', `/codes/${created.id}/reset`, { ifMatch: 1, body: {} }), 403);
  await json(await w.request('POST', `/codes/${created.id}/revoke`, { ifMatch: 1 }), 403);
  expect((await w.request('GET', `/codes/${created.id}/preview`)).status).toBe(200);
  w.rights.qrView = false;
  await json(await w.request('GET', `/codes/${created.id}/preview`), 403);
});

it('AC-EN-BE16-10 添加码过期即不可预览与说明，可重置续期；撤销后可重新签发采集码', async () => {
  const w = await world('ZZ_BE16_CODE_EXPIRE', { now: new Date(START) });
  const scheme = await w.scheme('ZZ_BE16_SCHEME');
  const created = await w.issue({ purpose: 'add_pending', schemeId: scheme.id });
  const token = await w.tokenOf(created.id);
  w.clock.now = new Date(START.getTime() + 30 * DAY - 1);
  expect(await available(w, 'add_pending', token)).toBe(true);
  w.clock.now = new Date(START.getTime() + 30 * DAY);
  expect(await available(w, 'add_pending', token)).toBe(false);
  expect((await codes(w, '?purpose=add_pending'))[0]).toMatchObject({ id: created.id, status: 'expired' });
  await json(await w.request('GET', `/codes/${created.id}/preview`), 409);
  const renewed = await json<Receipt>(
    await w.request('POST', `/codes/${created.id}/reset`, { ifMatch: 1, body: {} }),
    200,
  );
  expect(renewed.status).toBe('active');
  const collection = await w.issue({ purpose: 'collection_shared' });
  const collectionToken = await w.tokenOf(collection.id);
  const revoked = await json<Receipt>(await w.request('POST', `/codes/${collection.id}/revoke`, { ifMatch: 1 }), 200);
  expect(revoked).toMatchObject({ id: collection.id, revision: 2, status: 'revoked' });
  await json(await w.request('POST', `/codes/${collection.id}/revoke`, { ifMatch: 2 }), 409);
  await json(await w.request('POST', `/codes/${collection.id}/reset`, { ifMatch: 2, body: {} }), 409);
  expect(await available(w, 'collection_shared', collectionToken)).toBe(false);
  expect((await w.issue({ purpose: 'collection_shared' })).status).toBe('active');
});

it('AC-EN-BE16-10 并发重置同一版本只有一个成功，库内始终只有一个在用码', async () => {
  const w = await world('ZZ_BE16_CODE_RACE', { now: new Date(START) });
  const created = await w.issue({ purpose: 'collection_shared' });
  const attempts = await Promise.all(
    [0, 1, 2].map(() => w.request('POST', `/codes/${created.id}/reset`, { ifMatch: 1, body: {} })),
  );
  expect(attempts.map((res) => res.status).sort()).toEqual([200, 409, 409]);
  const active = await withTenant(w.db, w.tenant, async (tx) =>
    rowsOf<{ count: number }>(
      await tx.execute(sql`SELECT count(*)::int AS count FROM onboarding_public_codes
        WHERE tenant_id = ${w.tenant} AND purpose = 'collection_shared' AND revoked_at IS NULL`),
    ),
  );
  expect(active[0]!.count).toBe(1);
  const items = await codes(w);
  expect(items.filter(({ status }) => status === 'active')).toHaveLength(1);
});

it('AC-EN-BE16-10 台账、审计、日志与库内明文列都不含码明文，公共说明不含租户或个人数据', async () => {
  const logs = [
    vi.spyOn(console, 'log'),
    vi.spyOn(console, 'error'),
    vi.spyOn(console, 'warn'),
    vi.spyOn(console, 'info'),
  ];
  const w = await world('ZZ_BE16_CODE_SECRET', { now: new Date(START) });
  const created = await w.issue({ purpose: 'collection_shared' });
  const token = await w.tokenOf(created.id);
  const secret = token.split('.').at(-1)!;
  expect(secret.length).toBeGreaterThanOrEqual(32);
  await w.request('POST', `/codes/${created.id}/reset`, { ifMatch: 9, body: {} });
  const response = await w.explain('collection_shared', token);
  const text = await response.text();
  expect(response.headers.get('cache-control')).toMatch(/no-store/);
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(['available', 'purpose', 'summary', 'title']);
  for (const hidden of [w.tenant, w.org.id, 'ZZ_BE16', w.user]) expect(text).not.toContain(hidden);
  const stored = await withTenant(w.db, w.tenant, async (tx) => ({
    ledger: JSON.stringify(await tx.select().from(commandLedger)),
    audit: JSON.stringify(await tx.select().from(auditEvents)),
    codes: JSON.stringify(rowsOf(await tx.execute(sql`SELECT to_jsonb(c) AS row FROM onboarding_public_codes c`))),
  }));
  for (const [name, value] of Object.entries(stored)) expect(value, name).not.toContain(secret);
  expect(stored.codes).not.toContain(token);
  expect(JSON.stringify(logs.map((spy) => spy.mock.calls))).not.toContain(secret);
});

it('AC-EN-BE16-10 码按租户隔离：别的租户看不到、不能预览、重置或撤销，也不能凭本租户令牌之外的身份换取说明', async () => {
  const shared = { now: new Date(START) };
  const a = await world('ZZ_BE16_CODE_TENANT_A', shared);
  const b = await world('ZZ_BE16_CODE_TENANT_B', shared);
  const code = await a.issue({ purpose: 'collection_shared' });
  expect(await codes(b)).toEqual([]);
  await json(await b.request('GET', `/codes/${code.id}/preview`), 404);
  await json(await b.request('POST', `/codes/${code.id}/reset`, { ifMatch: 1, body: {} }), 404);
  await json(await b.request('POST', `/codes/${code.id}/revoke`, { ifMatch: 1 }), 404);
  expect((await b.issue({ purpose: 'collection_shared' })).id).not.toBe(code.id);
  const token = await a.tokenOf(code.id);
  const [locator, ...rest] = token.split('.');
  const foreign = (await b.tokenOf((await codes(b))[0]!.id)).split('.')[0]!;
  expect(await available(a, 'collection_shared', [foreign, ...rest].join('.'))).toBe(false);
  expect(locator).not.toBe(foreign);
  expect(await available(a, 'collection_shared', token)).toBe(true);
});
