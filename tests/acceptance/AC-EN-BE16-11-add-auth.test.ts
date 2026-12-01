import { randomUUID } from 'node:crypto';
import { onboardingAddSchemes, onboardingPublicCodes, sql, withTenant } from '@italent/db';
import { createTestDb, testDbMode } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import { mintToken, sealToken } from '../../apps/api/src/modules/onboarding/codes-token.js';
import { routeManifest } from '../../apps/api/src/route-policy/index.js';
import { json, START, world } from './AC-EN-BE16-10-support.js';
import { entryWorld } from './AC-EN-BE2a-support.js';

const POLICY = 'ZZ_BE16_POLICY_1';
const EMAIL = 'zz-be16-add@example.com';
const MINUTE = 60_000;
const denied = { status: 401, code: 'UNAUTHENTICATED' };
const unavailable = { status: 503, code: 'SERVICE_UNAVAILABLE' } as const;

type Binding = { tenantId: string; schemeId: string };
type Consent = { accepted: boolean; policyVersion: string };
type Contact = { channel: 'email' | 'sms'; address: string };
type Delivery = Contact & { tenantId: string; code: string };
type Reply = { status: number; challenge?: string; session?: string; expiresAt?: string };
type Ports = {
  challenge: (input: { codeToken: string; consent?: Consent; contact: Contact }) => Promise<Reply>;
  exchange: (input: Binding & { challenge: string; code: string }) => Promise<Reply>;
  readSession: (input: Binding & { session: string; contact: Contact }) => Promise<Reply>;
};

const contact = (address = EMAIL): Contact => ({ channel: 'email', address });
const consent = { accepted: true, policyVersion: POLICY };
const rate = (seconds: number) => ({
  status: 429,
  code: 'REQUEST_RATE_LIMITED',
  headers: { 'Retry-After': String(seconds) },
});
const locked = (seconds: number, unlockAt: Date) => ({
  status: 429,
  code: 'AUTH_LOCKED',
  headers: { 'Retry-After': String(seconds) },
  unlockAt: unlockAt.toISOString(),
});

async function fixture(label: string) {
  const w = await world(label);
  const send = vi.fn<(delivery: Delivery) => Promise<'sent' | 'failed' | 'unknown'>>(async () => 'sent');
  const deps = { db: w.db, clock: () => w.clock.now, onboardingAddAuth: { policyVersion: POLICY, send } };
  const app = createApp(deps);
  const absent = async () => unavailable;
  const ports: Ports = app.onboardingAddAuth ?? { challenge: absent, exchange: absent, readSession: absent };
  const at = (offset: number) => (w.clock.now = new Date(START.getTime() + offset));
  const issue = async (name: string, validityDays = 30) => {
    const scheme = await w.scheme(name);
    const code = await w.issue({ purpose: 'add_pending', schemeId: scheme.id, validityDays });
    return { code, codeToken: await w.tokenOf(code.id), schemeId: scheme.id, tenantId: w.tenant };
  };
  const ask = (source: { codeToken: string }, address = EMAIL, agreement = consent) =>
    ports.challenge({ codeToken: source.codeToken, consent: agreement, contact: contact(address) });
  const obtain = async (source: { codeToken: string }, address = EMAIL) => {
    const before = send.mock.calls.length;
    const result = await ask(source, address);
    expect(result).toMatchObject({ status: 202, challenge: expect.any(String) });
    expect(send.mock.calls).toHaveLength(before + 1);
    return { ...result, challenge: result.challenge!, code: send.mock.lastCall![0].code };
  };
  return { ...w, deps, app, ports, send, at, issue, ask, obtain };
}

it('AC-EN-BE16-11 生产装配的内部端口仅在明确同意后发码，采集用途和缺少渠道不可发码', async () => {
  const w = await fixture('be16-consent');
  const source = await w.issue('consent');
  expect(await json(await w.explain('add_pending', source.codeToken), 200)).toMatchObject({ available: true });
  expect(await w.ports.challenge({ codeToken: source.codeToken, contact: contact() })).toMatchObject(denied);
  expect(await w.ask(source, EMAIL, { ...consent, accepted: false })).toMatchObject(denied);
  expect(await w.ask(source, EMAIL, { ...consent, policyVersion: 'old' })).toMatchObject(denied);
  const shared = await w.request('POST', '/codes', { ifMatch: 0, body: { purpose: 'collection_shared' } });
  const sharedToken = await w.tokenOf((await json<{ id: string }>(shared, 201)).id);
  expect(await w.ask({ codeToken: sharedToken })).toMatchObject(denied);
  expect(await w.ask({ codeToken: 'invalid' })).toMatchObject(denied);
  expect(w.send).not.toHaveBeenCalled();
  await w.obtain(source);
  expect(w.send).toHaveBeenLastCalledWith({
    channel: 'email',
    address: EMAIL,
    code: expect.stringMatching(/^\d{6}$/),
    tenantId: w.tenant,
  });
  const withoutSender = createApp({ db: w.db, clock: w.deps.clock });
  expect(withoutSender.onboardingAddAuth).toBeUndefined();
});

it('AC-EN-BE16-11 第三次发码成功，第四次拒绝，滑动窗口逐条释放', async () => {
  const w = await fixture('be16-contact-limit');
  const source = await w.issue('contact-limit');
  await w.obtain(source);
  w.at(MINUTE);
  await w.obtain(source, EMAIL.toUpperCase());
  w.at(2 * MINUTE);
  await w.obtain(source, ` ${EMAIL} `);
  w.at(2 * MINUTE + 1);
  expect(await w.ask(source)).toEqual(rate(480));
  expect(w.send).toHaveBeenCalledTimes(3);
  w.at(10 * MINUTE - 1);
  expect(await w.ask(source)).toEqual(rate(1));
  w.at(10 * MINUTE);
  await w.obtain(source);
  expect(await w.ask(source)).toEqual(rate(60));
  expect(w.send).toHaveBeenCalledTimes(4);
});

it('AC-EN-BE16-11 租户第 200 次可发，跨方案和联系方式的第 201 次拒发；另一租户独立', async () => {
  const w = await fixture('be16-tenant-limit');
  const other = await fixture('be16-other-limit');
  const otherSource = await other.issue('other-limit');
  const first = await w.issue('tenant-first');
  const second = await w.issue('tenant-second');
  for (let index = 0; index < 200; index += 1) {
    await w.obtain(index % 2 === 0 ? first : second, `zz-be16-${index}@example.com`);
  }
  expect(await w.ask(second, EMAIL)).toEqual(rate(3600));
  expect(w.send).toHaveBeenCalledTimes(200);
  await other.obtain(otherSource);
  w.at(60 * MINUTE - 1);
  expect(await w.ask(first, EMAIL)).toEqual(rate(1));
  w.at(60 * MINUTE);
  await w.obtain(first);
});

it('AC-EN-BE16-11 重发不清错码，第五次锁定，期满可试且仅成功清零', async () => {
  const w = await fixture('be16-lockout');
  const source = await w.issue('lockout');
  const wrong = (proof: string) => (proof === '000000' ? '111111' : '000000');
  const first = await w.obtain(source);
  for (let index = 0; index < 3; index += 1) {
    expect(await w.ports.exchange({ ...source, ...first, code: wrong(first.code) })).toMatchObject(denied);
  }
  const second = await w.obtain(source);
  const request = { ...source, ...second, code: wrong(second.code) };
  expect(await w.ports.exchange(request)).toMatchObject(denied);
  expect(await w.ports.exchange(request)).toEqual(locked(900, new Date(START.getTime() + 15 * MINUTE)));
  expect(await w.ask(source)).toEqual(locked(900, new Date(START.getTime() + 15 * MINUTE)));
  expect(w.send).toHaveBeenCalledTimes(2);
  w.at(15 * MINUTE - 1);
  expect(await w.ask(source)).toEqual(locked(1, new Date(START.getTime() + 15 * MINUTE)));
  w.at(15 * MINUTE);
  const third = await w.obtain(source);
  expect(await w.ports.exchange({ ...source, ...third, code: wrong(third.code) })).toEqual(
    locked(900, new Date(START.getTime() + 30 * MINUTE)),
  );
  w.at(30 * MINUTE);
  const fourth = await w.obtain(source);
  expect(await w.ports.exchange({ ...source, ...fourth })).toMatchObject({ status: 200 });
  const fifth = await w.obtain(source);
  expect(await w.ports.exchange({ ...source, ...fifth, code: wrong(fifth.code) })).toMatchObject(denied);
});

it('AC-EN-BE16-11 挑战和会话按精确边界到期，且不得超过扫码来源码', async () => {
  const w = await fixture('be16-expiry');
  const source = await w.issue('expiry', 1);
  const expires = new Date(source.code.expiresAt!).getTime();
  const first = await w.obtain(source);
  expect(first.expiresAt).toBe(new Date(START.getTime() + 5 * MINUTE).toISOString());
  w.at(5 * MINUTE);
  expect(await w.ports.exchange({ ...source, ...first })).toMatchObject(denied);
  const second = await w.obtain(source);
  w.at(10 * MINUTE - 1);
  const session = await w.ports.exchange({ ...source, ...second });
  expect(session).toMatchObject({
    status: 200,
    session: expect.any(String),
    expiresAt: new Date(w.clock.now.getTime() + 15 * MINUTE).toISOString(),
  });
  const read = { ...source, session: session.session!, contact: contact() };
  w.at(25 * MINUTE - 2);
  expect(await w.ports.readSession(read)).toMatchObject({ status: 200 });
  w.at(25 * MINUTE - 1);
  expect(await w.ports.readSession(read)).toMatchObject(denied);
  w.at(expires - START.getTime() - 1000);
  const short = await w.obtain(source);
  expect(short.expiresAt).toBe(source.code.expiresAt);
  const shortSession = await w.ports.exchange({ ...source, ...short });
  expect(shortSession).toMatchObject({ status: 200, expiresAt: source.code.expiresAt });
  const shortRead = { ...read, session: shortSession.session! };
  w.at(expires - START.getTime() - 1);
  expect(await w.ports.readSession(shortRead)).toMatchObject({ status: 200 });
  w.at(expires - START.getTime());
  expect(await w.ports.readSession(shortRead)).toMatchObject(denied);
  expect(await w.ask(source)).toMatchObject(denied);
});

it('AC-EN-BE16-11 验证码单用、当前码代数复核、跨租户/方案及替换联系方式均拒绝', async () => {
  const w = await fixture('be16-bound');
  const other = await fixture('be16-bound-other');
  const source = await w.issue('binding');
  const alternate = await w.issue('alternate');
  const foreign = await other.issue('foreign');
  const proof = await w.obtain(source);
  for (const binding of [alternate, foreign]) {
    expect(await w.ports.exchange({ ...binding, ...proof })).toMatchObject(denied);
  }
  const request = { ...source, ...proof };
  const verified = await w.ports.exchange(request);
  expect(verified).toMatchObject({ status: 200, session: expect.any(String) });
  expect(await w.ports.exchange(request)).toMatchObject(denied);
  const read = { ...source, session: verified.session!, contact: contact() };
  expect(await w.ports.readSession(read)).toMatchObject({ status: 200 });
  expect(await w.ports.readSession({ ...read, contact: contact('zz-be16-different@example.com') })).toMatchObject(
    denied,
  );
  for (const binding of [alternate, foreign]) {
    expect(await w.ports.readSession({ ...read, ...binding })).toMatchObject(denied);
  }
  const pending = await w.obtain(source);
  await json(
    await w.request('POST', `/codes/${source.code.id}/reset`, { ifMatch: source.code.revision, body: {} }),
    200,
  );
  expect(await w.ports.readSession(read)).toMatchObject(denied);
  expect(await w.ports.exchange({ ...source, ...pending })).toMatchObject(denied);
  expect(await w.ask(source)).toMatchObject(denied);
});

it('AC-EN-BE16-11 不登记公共核验，日志、台账和持久化验证不含验证码或联系方式明文', async () => {
  const w = await fixture('be16-secret');
  const source = await w.issue('secret');
  const anonymous = (path: string) => path.startsWith('/api/onboarding/');
  const expected = ['/api/onboarding/public/code-explanation'];
  expect(w.app.routes.map(({ path }) => path).filter(anonymous)).toEqual(expected);
  expect(
    routeManifest(w.app)
      .declared.map(({ path }) => path)
      .filter(anonymous),
  ).toEqual(expected);
  const data = (table: string) =>
    withTenant(w.db, w.tenant, (tx) => tx.execute(sql`select * from ${sql.identifier(table)}`));
  const ledgerBefore = await data('command_ledger');
  const employmentBefore = await data('employment_employees');
  const pendingBefore = await data('onboarding_entry_cases');
  const proof = await w.obtain(source);
  const result = await w.ports.exchange({ ...source, ...proof });
  expect(result).toMatchObject({ status: 200 });
  expect(await data('command_ledger')).toEqual(ledgerBefore);
  expect(await data('employment_employees')).toEqual(employmentBefore);
  expect(await data('onboarding_entry_cases')).toEqual(pendingBefore);
  const journal = JSON.stringify(await data('audit_events'));
  expect(journal).toContain('onboarding.add-auth.issued');
  expect(journal).toContain('onboarding.add-auth.verified');
  for (const table of [
    'audit_events',
    'audit_operation_logs',
    'audit_command_failures',
    'command_ledger',
    'onboarding_add_challenges',
    'onboarding_add_sessions',
    'onboarding_add_auth_attempts',
  ]) {
    const rows = JSON.stringify(await data(table));
    for (const secret of [EMAIL, source.codeToken, proof.challenge, result.session!]) {
      expect(rows).not.toContain(secret);
    }
    expect(rows).not.toContain(JSON.stringify(proof.code));
  }
});

it('AC-EN-BE16-11 发送结果未知或失败不标送达、不自动重发，也不泄露供应端异常', async () => {
  const w = await fixture('be16-send-status');
  const source = await w.issue('send-status');
  w.send.mockImplementationOnce(async ({ address, code }) => {
    throw new Error(`${address} ${code}`);
  });
  w.send.mockResolvedValueOnce('failed');
  const consoleError = vi.spyOn(console, 'error');
  const consoleWarn = vi.spyOn(console, 'warn');
  try {
    expect(await w.ask(source)).toEqual(unavailable);
    expect(await w.ask(source)).toEqual(unavailable);
    expect(w.send).toHaveBeenCalledTimes(2);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
    await w.obtain(source);
    expect(await w.ask(source)).toEqual(rate(600));
    expect(w.send).toHaveBeenCalledTimes(3);
  } finally {
    consoleError.mockRestore();
    consoleWarn.mockRestore();
  }
});

it('AC-EN-BE16-11 从 0249 前升级，既有添加码仍可核验且不补写档案', async () => {
  const handle = await createTestDb({ migrateBefore: '_be16_add_auth' });
  try {
    const old = await entryWorld(handle.db, 'be16-before-upgrade');
    const tenantId = old.session.tenant.id;
    const schemeId = randomUUID();
    const id = randomUUID();
    const minted = mintToken(tenantId);
    await withTenant(handle.db, tenantId, async (tx) => {
      await tx.insert(onboardingAddSchemes).values({ tenantId, id: schemeId, name: 'old', orgId: old.org.id });
      await tx.insert(onboardingPublicCodes).values({
        tenantId,
        id,
        schemeId,
        purpose: 'add_pending',
        publicId: minted.publicId,
        secretDigest: minted.secretDigest,
        sealed: sealToken(minted.token, tenantId, id, 'add_pending'),
        issuedAt: START,
        issuedBy: old.session.user.id,
        expiresAt: new Date(START.getTime() + 60 * MINUTE),
      });
    });
    await handle.migrate();
    const send = vi.fn(async () => 'sent' as const);
    const app = createApp({ db: handle.db, clock: () => START, onboardingAddAuth: { policyVersion: POLICY, send } });
    expect(
      await app.onboardingAddAuth?.challenge({ codeToken: minted.token, consent, contact: contact() }),
    ).toMatchObject({ status: 202 });
    expect(send).toHaveBeenCalledOnce();
    const after = await withTenant(handle.db, tenantId, (tx) => tx.execute(sql`select id from onboarding_entry_cases`));
    expect(Array.isArray(after) ? after : (after as { rows: unknown[] }).rows).toHaveLength(0);
  } finally {
    await handle.close();
  }
});

it.skipIf(testDbMode() !== 'pg')('AC-EN-BE16-11 两连接同时交换同一挑战只签发一个会话', async () => {
  const w = await fixture('be16-auth-race');
  const source = await w.issue('race');
  const proof = await w.obtain(source);
  const secondApp = createApp(w.deps);
  const second = secondApp.onboardingAddAuth ?? w.ports;
  const results = await Promise.all([
    w.ports.exchange({ ...source, ...proof }),
    second.exchange({ ...source, ...proof }),
  ]);
  expect(results.map((result) => result.status).sort()).toEqual([200, 401]);
});
