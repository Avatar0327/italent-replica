/**
 * AC-EN-BE16-10 第 2 轮（Sol 审查 P2-2 / P2-3 / P2-4 与 P3）：有效期默认值、签发的 If-Match、
 * 公共说明页的统一失败应答，以及令牌各段在查库前的形状校验。授权用夹具里的桩，真实授权器见 r2-real。
 */
import { afterEach, expect, it, vi } from 'vitest';
import {
  DAY,
  json,
  PUBLIC_PATH,
  CODE_TOKEN_HEADER,
  START,
  world,
  type Explanation,
  type Receipt,
} from './AC-EN-BE16-10-support.js';

afterEach(() => vi.restoreAllMocks());

const reset = async (w: Awaited<ReturnType<typeof world>>, code: Receipt, validityDays?: number) =>
  w.request('POST', `/codes/${code.id}/reset`, {
    ifMatch: code.revision,
    body: validityDays === undefined ? {} : { validityDays },
  });
const issueBody = (schemeId: string, validityDays?: number) => ({
  purpose: 'add_pending',
  schemeId,
  ...(validityDays === undefined ? {} : { validityDays }),
});

it('AC-EN-BE16-10 P2-2 省略有效期取 min(30, 方案上限)；显式值不得超过方案上限或 365', async () => {
  const w = await world('ZZ_BE16_R2_VALIDITY', { now: new Date(START) });
  const short = await w.scheme('ZZ_BE16_R2_SHORT', { validityDays: 10 });
  const long = await w.scheme('ZZ_BE16_R2_LONG', { validityDays: 365 });
  const shortCode = await w.issue({ purpose: 'add_pending', schemeId: short.id });
  expect(new Date(shortCode.expiresAt!).getTime()).toBe(START.getTime() + 10 * DAY);
  const longCode = await w.issue({ purpose: 'add_pending', schemeId: long.id });
  expect(new Date(longCode.expiresAt!).getTime()).toBe(START.getTime() + 30 * DAY);

  const resetLong = await json<Receipt>(await reset(w, longCode), 200);
  expect(new Date(resetLong.expiresAt!).getTime()).toBe(START.getTime() + 30 * DAY);
  const resetShort = await json<Receipt>(await reset(w, shortCode), 200);
  expect(new Date(resetShort.expiresAt!).getTime()).toBe(START.getTime() + 10 * DAY);

  await json(await reset(w, resetShort, 11), 400);
  await json(await reset(w, resetLong, 366), 400);
  const year = await json<Receipt>(await reset(w, resetLong, 365), 200);
  expect(new Date(year.expiresAt!).getTime()).toBe(START.getTime() + 365 * DAY);
  await json(await w.request('POST', '/codes', { ifMatch: 0, body: issueBody(short.id, 11) }), 400);
});

it('AC-EN-BE16-10 P2-3 签发读取并校验 If-Match：缺失 400，非 0 为 409，新建要求 0', async () => {
  const w = await world('ZZ_BE16_R2_IFMATCH', { now: new Date(START) });
  const scheme = await w.scheme('ZZ_BE16_R2_SCHEME');
  const body = issueBody(scheme.id);
  const missing = await w.request('POST', '/codes', { body });
  expect(missing.status, await missing.clone().text()).toBe(400);
  expect(JSON.stringify(await missing.json())).toContain('REVISION_REQUIRED');
  const stale = await w.request('POST', '/codes', { ifMatch: 3, body });
  expect(stale.status, await stale.clone().text()).toBe(409);
  const ok = await w.request('POST', '/codes', { ifMatch: 0, body });
  expect(ok.status, await ok.clone().text()).toBe(201);
});

type Probe = { status: number; body: unknown; cache: string | null; referrer: string | null };
const probe = async (response: Response): Promise<Probe> => ({
  status: response.status,
  body: await response.json(),
  cache: response.headers.get('cache-control'),
  referrer: response.headers.get('referrer-policy'),
});

it('AC-EN-BE16-10 P2-4 公共说明页所有失败同一状态与响应体，且都带 no-store 与 no-referrer', async () => {
  const w = await world('ZZ_BE16_R2_PUBLIC', { now: new Date(START) });
  const scheme = await w.scheme('ZZ_BE16_R2_SCHEME');
  const code = await w.issue({ purpose: 'add_pending', schemeId: scheme.id });
  const token = await w.tokenOf(code.id);
  const bare = (query: string, headers: Record<string, string> = {}) =>
    w.api.app.request(`${PUBLIC_PATH}${query}`, { headers });
  const withToken = (value: string) => ({ [CODE_TOKEN_HEADER]: value });

  const failures: Record<string, Response> = {
    非法用途: await bare('?purpose=other', withToken(token)),
    缺用途: await bare('', withToken(token)),
    空用途: await bare('?purpose=', withToken(token)),
    无令牌: await bare('?purpose=add_pending'),
    令牌乱写: await w.explain('add_pending', 'not-a-token'),
    超长令牌: await w.explain('add_pending', 'a'.repeat(400)),
    用途不符: await w.explain('collection_shared', token),
    改动令牌: await w.explain('add_pending', token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A')),
  };
  await json(await reset(w, code), 200);
  failures['已撤销'] = await w.explain('add_pending', token);
  const probes = await Promise.all(
    Object.entries(failures).map(async ([name, res]) => [name, await probe(res)] as const),
  );
  const [firstName, first] = probes[0]!;
  expect(first).toMatchObject({ status: 200, body: { available: false }, cache: 'no-store', referrer: 'no-referrer' });
  for (const [name, one] of probes) expect(one, `${name} 应与 ${firstName} 一致`).toEqual(first);
});

it('AC-EN-BE16-10 P2-4 库访问异常时公共说明页仍是同一个「不可用」应答', async () => {
  const w = await world('ZZ_BE16_R2_PUBLIC_ERR', { now: new Date(START) });
  const scheme = await w.scheme('ZZ_BE16_R2_SCHEME');
  const token = await w.tokenOf((await w.issue({ purpose: 'add_pending', schemeId: scheme.id })).id);
  const baseline = await probe(await w.explain('add_pending', 'not-a-token'));
  vi.spyOn(w.db, 'transaction').mockRejectedValue(new Error('ZZ_BE16_SYNTHETIC_DB_DOWN'));
  const failed = await probe(await w.explain('add_pending', token));
  expect(failed).toEqual(baseline);
  expect(JSON.stringify(failed)).not.toContain('ZZ_BE16_SYNTHETIC_DB_DOWN');
});

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
/** 同一字节的另一种（非规范）base64url 写法：末字符的未用低位不同。 */
const nonCanonical = (text: string) => {
  const value = ALPHABET.indexOf(text.at(-1)!);
  return text.slice(0, -1) + ALPHABET[(value & 0b111100) | (((value & 3) + 1) & 3)]!;
};

it('AC-EN-BE16-10 P3 令牌各段固定长度与规范编码：形状不符在查库之前就被拒绝', async () => {
  const w = await world('ZZ_BE16_R2_SHAPE', { now: new Date(START) });
  const scheme = await w.scheme('ZZ_BE16_R2_SCHEME');
  const token = await w.tokenOf((await w.issue({ purpose: 'add_pending', schemeId: scheme.id })).id);
  const [tenantPart, check, publicId, secret] = token.split('.') as [string, string, string, string];
  expect([tenantPart, check, publicId, secret].map((part) => part.length)).toEqual([22, 22, 12, 43]);
  const spy = vi.spyOn(w.db, 'transaction');
  const shapes = {
    密钥末位非规范: [tenantPart, check, publicId, nonCanonical(secret)],
    密钥多一位: [tenantPart, check, publicId, `${secret}A`],
    密钥少一位: [tenantPart, check, publicId, secret.slice(0, -1)],
    多一段: [tenantPart, check, publicId, secret, 'x'],
  };
  for (const [name, parts] of Object.entries(shapes)) {
    const res = await w.explain('add_pending', parts.join('.'));
    expect(res.status, name).toBe(200);
    expect(((await res.json()) as Explanation).available, name).toBe(false);
    expect(spy, `${name} 不应访问数据库`).not.toHaveBeenCalled();
  }
  expect(((await (await w.explain('add_pending', token)).json()) as Explanation).available).toBe(true);
  expect(spy).toHaveBeenCalled();
});
