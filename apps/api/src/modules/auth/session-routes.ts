/** B-01 登出与会话资料（设计 §4.3、§4.5、§5.5）：响应一律 no-store；登出不区分分支一律 204 并清 Cookie。 */
import { type Db, sql, type Tx, withPlatform } from '@italent/db';
import type { Context } from 'hono';
import { errorResponse } from '../../errors.js';
import type { AuthDeps } from './routes.js';
import { sessionCookieName } from './session-cookie.js';
import { admitPlatformIn, createSessionIdentityResolver, rows, type SessionRef } from './session-resolver.js';
import { sessionTokenHash, touchSession } from './session-resolver.js';

const resolverFor = (db: Db, deps: AuthDeps) => {
  const production = deps.production ?? process.env['NODE_ENV'] === 'production';
  return { production, resolver: createSessionIdentityResolver(db, { production, now: deps.now }) };
};

export function logoutHandler(db: Db | undefined, deps: AuthDeps = {}) {
  const ctx = db && resolverFor(db, deps);
  return async (c: Context) => {
    c.header('Cache-Control', 'no-store');
    if (!db || !ctx) return errorResponse(c, 'SERVICE_UNAVAILABLE', '服务未就绪');
    const hash = sessionTokenHash(c.req.raw, ctx.production);
    if (hash) {
      const now = ctx.resolver.lockNow(); // 生产为 null：库内取账号锁与会话行锁后再取当前时钟复验
      await withPlatform(db, (tx) => tx.execute(sql`SELECT auth_logout(decode(${hash}, 'hex'), ${now}::timestamptz)`));
    }
    // 清除 Cookie 的属性与签发处（routes.ts，设计 §7.1）逐项相同，只把值置空并 Max-Age=0
    const attrs = ['Path=/', 'HttpOnly', ...(ctx.production ? ['Secure'] : []), 'SameSite=Strict', 'Max-Age=0'];
    c.header('Set-Cookie', `${sessionCookieName(ctx.production)}=; ${attrs.join('; ')}`);
    return c.body(null, 204);
  };
}

/** 同一 REPEATABLE READ 只读快照：先验会话，再读本人与 active 成员关系 × active 租户（§5.5 读取边界）。 */
async function profileIn(tx: Tx, ref: SessionRef, now: string) {
  const admission = await admitPlatformIn(tx, ref, now);
  if (admission.outcome === 'unauthenticated') return null;
  const [user] = rows<{ id: string; displayName: string; login: string }>(
    await tx.execute(
      sql`SELECT id, display_name AS "displayName", email AS login FROM users WHERE id = ${ref.userId}::uuid`,
    ),
  );
  const contexts = rows<{ id: string; name: string }>(
    await tx.execute(sql`SELECT tenant_id AS id, tenant_name AS name FROM auth_user_contexts(${ref.userId}::uuid)
      WHERE kind = 'tenant'`),
  );
  return {
    user,
    tenants: contexts,
    platformOperator: admission.outcome === 'ok',
    expiresAt: admission.expires_at,
    rememberMe: admission.remember_me,
    passwordChangedAt: admission.password_changed_at,
  };
}

export function sessionHandler(db: Db | undefined, deps: AuthDeps = {}) {
  const ctx = db && resolverFor(db, deps);
  return async (c: Context) => {
    c.header('Cache-Control', 'no-store');
    if (!db || !ctx) return errorResponse(c, 'SERVICE_UNAVAILABLE', '服务未就绪');
    const [ref, now] = [await ctx.resolver.session(c.req.raw), ctx.resolver.now()];
    const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;
    const profile = ref && (await withPlatform(db, (tx) => profileIn(tx, ref, now), snapshot));
    // 查询最终通过才算该次准入，随后以同一会话引用刷新活动；等锁期间被撤销或过期则 401
    if (!ref || !profile || !(await touchSession(db, ref, ctx.resolver.lockNow()))) {
      return errorResponse(c, 'UNAUTHENTICATED', '未登录或身份无效');
    }
    return c.json(profile);
  };
}
