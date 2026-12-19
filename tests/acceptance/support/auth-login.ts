/** B-01 S1b-2 夹具：造可登录账号、起带注入配置的应用、发登录请求。只用假 pepper、小 scrypt 参数（设计 §10）。 */
import { createHash } from 'node:crypto';
import { type Db, sql } from '@italent/db';
import { createApp } from '../../../apps/api/src/app.js';
import { hashPassword } from '../../../apps/api/src/modules/survey360/credentials.js';
import { makeOperator, member, newTenant, newUser } from './auth-s1a.js';

export const LIGHT = { N: 16, r: 8, p: 1 };
export const LIGHT_OLD = { N: 32, r: 8, p: 1 };
export const PEPPERS = { keys: new Map([['v1', Buffer.alloc(32, 7)]]), current: 'v1' };
export const PASSWORD = 'correct horse battery staple';
export const BASE = Date.UTC(2026, 0, 1, 8);
export type Auth = Record<string, unknown>;
export type Seed = {
  password?: string;
  params?: typeof LIGHT;
  pepper?: string;
  status?: 'active' | 'disabled';
  context?: 'member' | 'operator' | 'none';
  credential?: 'ok' | 'none' | 'corrupt';
  email?: string | null;
};

/** 造账号：成员 / 运营 / 无上下文，凭据按 pepper 与参数写摘要；email 可改写成虚拟登录名或 NULL。 */
export async function seedAccount(db: Db, over: Seed = {}) {
  const user = await newUser(db);
  if ((over.context ?? 'member') === 'member') await member(db, (await newTenant(db)).id, user.id);
  if (over.context === 'operator') await makeOperator(db, user.id);
  const params = over.params ?? LIGHT;
  const key = PEPPERS.keys.get(over.pepper ?? 'v1') ?? Buffer.alloc(32, 9);
  const digest =
    over.credential === 'corrupt'
      ? 'scrypt$bad'
      : await hashPassword(key, (over.password ?? PASSWORD).normalize('NFKC'), params);
  if (over.credential !== 'none')
    await db.execute(sql`INSERT INTO auth_password_credentials (user_id, digest, pepper_version)
      VALUES (${user.id}::uuid, ${digest}, ${over.pepper ?? 'v1'})`);
  if (over.status === 'disabled')
    await db.execute(sql`UPDATE users SET status = 'disabled' WHERE id = ${user.id}::uuid`);
  if (over.email !== undefined)
    await db.execute(sql`UPDATE users SET email = ${over.email} WHERE id = ${user.id}::uuid`);
  return { id: user.id, login: user.email as string };
}

export function appFor(db: Db, auth: Auth = {}, clock = { now: BASE }) {
  const app = createApp({
    db,
    auth: { peppers: PEPPERS, accepted: [LIGHT], now: () => clock.now, production: true, ...auth },
  } as never);
  return { app, clock };
}

export const login = (
  app: { request: (...a: never[]) => unknown },
  body: unknown,
  headers: Record<string, string> = {},
) =>
  (app as { request: (p: string, i: RequestInit) => Promise<Response> }).request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

/** 同形比较口径（设计 §8）：状态码、正文、认证相关响应头；排除 Date 与 X-Trace-Id。 */
export async function shape(res: Response) {
  const headers: [string, string][] = [];
  res.headers.forEach((value, name) => {
    if (!['date', 'x-trace-id'].includes(name)) headers.push([name, value]);
  });
  headers.sort();
  return { status: res.status, body: await res.text(), headers };
}

export const sha256 = (token: string) => createHash('sha256').update(Buffer.from(token, 'base64url')).digest('hex');
export const tokenOf = (res: Response) => /=([^;]+);/.exec(res.headers.get('set-cookie') ?? '')?.[1] ?? '';
