/** B-01 S1c-1a 夹具：用会话 resolver 装配应用、带 Cookie 发请求、直接植入会话行。只用 auth-login.ts 的假 pepper。 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { type Db, sql, withTenant } from '@italent/db';
import { installTenantProbe } from '@italent/testkit';
import { createApp } from '../../../apps/api/src/app.js';
import { denyAllIdentity, type IdentityResolver } from '../../../apps/api/src/identity.js';
import { BASE, LIGHT, login, PASSWORD, PEPPERS, tokenOf } from './auth-login.js';
import { rowsOf } from './auth-s1a.js';
import { PROBE_POLICIES, probeRoutes } from './probe-routes.js';
import { allowAll } from './tenant-api.js';

/** 登出请求从一开始就带同源头（S1c-1b 的同源校验落地后无需改夹具）。 */
export const SAME_ORIGIN = { origin: 'http://localhost', 'sec-fetch-site': 'same-origin' };
export const COOKIE = { production: '__Host-italent_session', development: 'italent_session' } as const;
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

type Clock = { now: number };
type Send = { token?: string; tenant?: string; method?: string; headers?: Record<string, string> };

// 红测阶段 resolver 模块尚未落地：按路径动态加载，缺失时退回 denyAll，让用例按断言失败而不是导入异常。
const RESOLVER = '../../../apps/api/src/modules/auth/session-resolver.js';
async function resolverFor(db: Db, production: boolean, clock: Clock): Promise<IdentityResolver> {
  const mod = (await import(/* @vite-ignore */ RESOLVER).catch(() => null)) as {
    createSessionIdentityResolver: (db: Db, o: { production: boolean; now: () => number }) => IdentityResolver;
  } | null;
  return mod ? mod.createSessionIdentityResolver(db, { production, now: () => clock.now }) : denyAllIdentity;
}

/** 会话应用：登录、登出、会话资料与租户探针 / 平台接口同一时钟；production 决定 Cookie 名与 Secure。 */
export async function sessionApp(db: Db, options: { production?: boolean; clock?: Clock } = {}) {
  const production = options.production ?? true;
  const clock = options.clock ?? { now: BASE };
  await installTenantProbe(db);
  const app = createApp({
    db,
    authorize: allowAll,
    tenantRoutes: [probeRoutes],
    routePolicies: [PROBE_POLICIES],
    identity: await resolverFor(db, production, clock),
    clock: () => new Date(clock.now),
    auth: { peppers: PEPPERS, accepted: [LIGHT], now: () => clock.now, production },
  } as never) as { request: (path: string, init: RequestInit) => Response | Promise<Response> };
  const name = production ? COOKIE.production : COOKIE.development;
  const send = (path: string, init: Send = {}) =>
    Promise.resolve(
      app.request(path, {
        method: init.method ?? 'GET',
        headers: {
          ...(init.token === undefined ? {} : { cookie: `${name}=${init.token}` }),
          ...(init.tenant === undefined ? {} : { 'x-tenant-id': init.tenant }),
          ...init.headers,
        },
      }),
    );
  return {
    app,
    clock,
    name,
    send,
    signIn: async (loginName: string, rememberMe = false, headers: Record<string, string> = {}) => {
      const res = await login(app as never, { login: loginName, password: PASSWORD, rememberMe }, headers);
      if (res.status !== 200) throw new Error(`登录夹具失败：${res.status}`);
      return tokenOf(res);
    },
    probe: (token: string, tenant: string) => send('/api/tenant/probes', { token, tenant }),
    platform: (token: string, tenant: string) => send(`/api/platform/tenants/${tenant}`, { token }),
    logout: (token?: string) => send('/api/auth/logout', { token, method: 'POST', headers: SAME_ORIGIN }),
    session: (token?: string) => send('/api/auth/session', { token }),
  };
}

export const hashOf = (token: string) => createHash('sha256').update(Buffer.from(token, 'base64url')).digest('hex');

/** 隔离夹具：直接植入一行会话（时间相对 BASE，代次缺省取账号当前代次），返回 id 与 Cookie 令牌。 */
export async function plantSession(
  db: Db,
  userId: string,
  over: Partial<{ epoch: number; createdAt: number; lastSeenAt: number; expiresAt: number; remember: boolean }> = {},
) {
  const [id, token] = [randomUUID(), randomBytes(32).toString('base64url')];
  const at = (ms: number) => new Date(ms).toISOString();
  await db.execute(sql`INSERT INTO auth_sessions (id, token_hash, user_id, credential_epoch, remember_me,
      created_at, last_seen_at, absolute_expires_at)
    VALUES (${id}::uuid, decode(${hashOf(token)}, 'hex'), ${userId}::uuid,
      COALESCE(${over.epoch ?? null}::bigint,
        (SELECT credential_epoch FROM auth_account_state WHERE user_id = ${userId}::uuid)),
      ${over.remember ?? false},
      ${at(over.createdAt ?? BASE)}::timestamptz, ${at(over.lastSeenAt ?? over.createdAt ?? BASE)}::timestamptz,
      ${at(over.expiresAt ?? (over.createdAt ?? BASE) + 12 * HOUR)}::timestamptz)`);
  return { id, token };
}

export type SessionRow = { id: string; lastSeen: number; revoked: boolean; reason: string | null };
export async function sessionByToken(db: Db, token: string): Promise<SessionRow | undefined> {
  const [row] = rowsOf<{ id: string; last_seen: number; revoked: boolean; reason: string | null }>(
    await db.execute(sql`SELECT id::text, (extract(epoch FROM last_seen_at) * 1000)::float8 AS last_seen,
      revoked_at IS NOT NULL AS revoked,
      revoke_reason AS reason FROM auth_sessions WHERE token_hash = decode(${hashOf(token)}, 'hex')`),
  );
  return row && { id: row.id, lastSeen: Math.round(Number(row.last_seen)), revoked: row.revoked, reason: row.reason };
}

/** 台账与业务审计写入计数（S1-12）：租户表经 withTenant（普通角色下 FORCE RLS），平台表直接读。 */
export async function ledgerWrites(db: Db, tenantId: string) {
  const [tenant] = await withTenant(db, tenantId, async (tx) =>
    rowsOf<{ n: number }>(
      await tx.execute(sql`SELECT (SELECT count(*) FROM audit_events)::int + (SELECT count(*) FROM command_ledger)::int
        AS n`),
    ),
  );
  const [platform] = rowsOf<{ n: number }>(
    await db.execute(sql`SELECT (SELECT count(*) FROM platform_audit_events)::int
      + (SELECT count(*) FROM platform_command_ledger)::int AS n`),
  );
  return tenant!.n + platform!.n;
}

/** Set-Cookie 拆成名称与属性集合，便于逐项比较签发与清除。 */
export function cookieParts(res: Response) {
  const [pair, ...attrs] = (res.headers.get('set-cookie') ?? '').split(';').map((s) => s.trim());
  const [name, value] = (pair ?? '').split('=');
  return {
    name,
    value,
    attrs: attrs.filter((a) => !a.startsWith('Max-Age=')).sort(),
    maxAge: attrs.find((a) => a.startsWith('Max-Age=')),
  };
}
