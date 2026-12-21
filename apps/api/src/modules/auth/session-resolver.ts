/** B-01 会话识别与准入（设计 §5.5）：识别只给内部会话引用，有效性由随后的准入判定。时钟随 resolver 注入。 */
import { createHash } from 'node:crypto';
import { type Db, sql, type Tx, withPlatform, withTenant } from '@italent/db';
import type { IdentityResolver } from '../../identity.js';
import { sessionCookieName } from './session-cookie.js';

export type SessionRef = { readonly userId: string; readonly sessionId: string; readonly epoch: string };
/** now()：服务端时钟的 ISO 时间，准入与活动刷新共用同一个值。 */
export type SessionIdentityResolver = IdentityResolver & {
  session(request: Request): Promise<SessionRef | null>;
  now(): string;
};

export const rows = <T>(result: unknown) =>
  (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as T[];
export const isSessionResolver = (identity: IdentityResolver): identity is SessionIdentityResolver =>
  'session' in identity;

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const ISO = 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"';

/** Cookie 令牌的 SHA-256（hex）：只认规范的 32 字节 base64url，缺失、畸形、非规范编码都当没有令牌（设计 §3.3）。 */
export function sessionTokenHash(request: Request, production: boolean): string | null {
  const prefix = `${sessionCookieName(production)}=`;
  const pairs = (request.headers.get('cookie') ?? '').split(';').map((part) => part.trim());
  const token = pairs.find((part) => part.startsWith(prefix))?.slice(prefix.length) ?? '';
  const raw = Buffer.from(token, 'base64url');
  return TOKEN.test(token) && raw.toString('base64url') === token
    ? createHash('sha256').update(raw).digest('hex')
    : null;
}

export function createSessionIdentityResolver(
  db: Db,
  options: { production: boolean; now?: (() => number) | undefined },
): SessionIdentityResolver {
  const session = async (request: Request) => {
    const hash = sessionTokenHash(request, options.production);
    if (!hash) return null;
    const query = sql`SELECT user_id AS "userId", session_id AS "sessionId", credential_epoch::text AS epoch
      FROM auth_resolve_session(decode(${hash}, 'hex'))`;
    return rows<SessionRef>(await withPlatform(db, (tx) => tx.execute(query)))[0] ?? null;
  };
  return {
    session,
    resolve: async (request) => (await session(request))?.userId ?? null,
    now: () => new Date((options.now ?? Date.now)()).toISOString(),
  };
}

const args = (ref: SessionRef, now: string) => sql`${ref.sessionId}::uuid, ${ref.epoch}::bigint, ${now}::timestamptz`;

/** 平台准入，另带会话资料所需的本会话字段；在调用方的平台事务内执行，便于会话资料共用一个快照。 */
export async function admitPlatformIn(tx: Tx, ref: SessionRef, now: string) {
  type Admission = { outcome: string; expires_at: string; remember_me: boolean; password_changed_at: string };
  const query = sql`SELECT outcome, remember_me, to_char(expires_at AT TIME ZONE 'UTC', ${ISO}) AS expires_at,
      to_char(password_changed_at AT TIME ZONE 'UTC', ${ISO}) AS password_changed_at
    FROM auth_admit_platform(${args(ref, now)})`;
  return rows<Admission>(await tx.execute(query))[0]!;
}

export async function admitTenant(db: Db, ref: SessionRef, tenantId: string, now: string) {
  const query = sql`SELECT outcome, tenant_name AS "tenantName", timezone FROM auth_admit_tenant(${args(ref, now)})`;
  const result = await withTenant(db, tenantId, (tx) => tx.execute(query));
  return rows<{ outcome: string; tenantName: string; timezone: string }>(result)[0]!;
}

/** 准入通过后以同一会话引用单调刷新活动（§5.5 活动）；等锁期间被撤销或已过期时返回 false，调用方回 401。 */
export async function touchSession(db: Db, ref: SessionRef, now: string): Promise<boolean> {
  const result = await withPlatform(db, (tx) => tx.execute(sql`SELECT auth_touch_session(${args(ref, now)}) AS ok`));
  return rows<{ ok: boolean }>(result)[0]?.ok === true;
}
