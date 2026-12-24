/** B-01 会话识别与准入（设计 §5.5）：识别只给内部会话引用，有效性由随后的准入判定。时钟随 resolver 注入。 */
import { createHash } from 'node:crypto';
import { type Db, sql, transactionKey, type Tx, withPlatform, withTenant } from '@italent/db';
import { AppError } from '../../errors.js';
import type { TenantContext } from '../../tenant-context.js';
import type { IdentityResolver } from '../../identity.js';
import { sessionCookieName } from './session-cookie.js';

export type SessionRef = { readonly userId: string; readonly sessionId: string; readonly epoch: string };
/** now()：准入用的服务端时钟；lockNow()：锁后复验时刻，注入时钟时同 now()，生产为 null（库内锁后取当前时钟）。 */
export type SessionIdentityResolver = IdentityResolver & {
  session(request: Request): Promise<SessionRef | null>;
  now(): string;
  lockNow(): string | null;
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
    lockNow: () => (options.now ? new Date(options.now()).toISOString() : null),
  };
}

const args = (ref: SessionRef, now: string | null) =>
  sql`${ref.sessionId}::uuid, ${ref.epoch}::bigint, ${now}::timestamptz`;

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

/** 准入通过后以同一会话引用单调刷新活动（§5.5.1）；锁后按当前时钟复验，等锁期间被撤销或已过期时返回 false，调用方回 401。 */
export async function touchSession(db: Db, ref: SessionRef, now: string | null): Promise<boolean> {
  const result = await withPlatform(db, (tx) => tx.execute(sql`SELECT auth_touch_session(${args(ref, now)}) AS ok`));
  return rows<{ ok: boolean }>(result)[0]?.ok === true;
}

type Actor = Pick<TenantContext, 'userId' | 'session'>;
// adminCommand 和任职钩子只传最小业务字段。保存点共用根事务键，不把会话带到提交后任务。
const commandSessions = new WeakMap<object, NonNullable<Actor['session']>>();

function checkOutcome(outcome: string) {
  if (outcome === 'not_member') throw new AppError('TENANT_NOT_MEMBER', '不是该租户的成员');
  if (outcome === 'unavailable') throw new AppError('TENANT_UNAVAILABLE', '租户暂不可用');
  if (outcome === 'conflict') throw new AppError('CONFLICT', '该账号正在被其他操作登记', { reason: 'BUSY' });
  if (outcome !== 'ok') throw new AppError('UNAUTHENTICATED', '未登录或身份无效');
}

export async function recheckTenant(tx: Tx, ctx: Actor) {
  const ref = ctx.session;
  if (!ref) return;
  if (ref.userId !== ctx.userId) throw new AppError('UNAUTHENTICATED', '未登录或身份无效');
  const now = sql`coalesce(${ref.lockNow()}::timestamptz, clock_timestamp())`;
  const result = await tx.execute(sql`SELECT outcome FROM auth_admit_tenant(${ref.sessionId}, ${ref.epoch}, ${now})`);
  checkOutcome(rows<{ outcome: string }>(result)[0]!.outcome);
  commandSessions.set(transactionKey(tx), ref);
}

export async function holdTenant(tx: Tx, ctx: Actor, update?: string, email?: string) {
  const ref = ctx.session ?? commandSessions.get(transactionKey(tx));
  if (!ref) return;
  const result = await tx.execute(sql`SELECT * FROM auth_hold_tenant(
    ${args(ref, ref.lockNow())}, ${update ?? null}::uuid, ${email ?? null}::text)`);
  const row = rows<{ outcome: string; account_id: string | null }>(result)[0]!;
  checkOutcome(row.outcome);
  return row.account_id;
}

// 不改账号的入口只前移 users 锁，成员锁后才复核 state。
export async function lockMemberUsers(tx: Tx, ctx: Actor, targets: string[] = []) {
  const ref = ctx.session ?? commandSessions.get(transactionKey(tx));
  if (!ref) return;
  const ids = [...new Set([ref.userId, ...targets].map((id) => id.toLowerCase()))].sort();
  for (const id of ids) await tx.execute(sql`SELECT tenant_lock_account(${id}::uuid)`);
}
