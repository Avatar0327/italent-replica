/** B-01 登录路由（设计 §5.5、§7.1、§8）：失败一律同形 401；认证响应不缓存。 */
import type { Db } from '@italent/db';
import type { Context } from 'hono';
import { errorResponse } from '../../errors.js';
import type { ErrorCode } from '../../errors.js';
import { requestBucket } from '../survey360/client-ip.js';
import { createLogin, type LoginOptions } from './login.js';
import { sessionCookieName } from './session-cookie.js';

export type AuthDeps = LoginOptions & { production?: boolean; trustedProxyCidrs?: readonly string[] };

const FAILED = '账号或密码错误';
const body = async (c: Context) => {
  const value = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const ok = typeof value?.['login'] === 'string' && typeof value['password'] === 'string';
  const remember = value?.['rememberMe'];
  if (!ok || (remember !== undefined && typeof remember !== 'boolean')) return null;
  return { login: value['login'] as string, password: value['password'] as string, rememberMe: remember === true };
};

// 未配置数据库时路由仍登记在册，处理函数直接报未就绪（同 /ops/metrics/db 的做法）
export function loginHandler(db: Db | undefined, deps: AuthDeps = {}) {
  const login = db ? createLogin(db, deps) : undefined;
  const production = deps.production ?? process.env['NODE_ENV'] === 'production';
  return async (c: Context) => {
    c.header('Cache-Control', 'no-store');
    if (!login) return errorResponse(c, 'SERVICE_UNAVAILABLE', '服务未就绪');
    const input = await body(c);
    if (!input) return errorResponse(c, 'VALIDATION_FAILED', '请求格式不正确');
    const result = await login({ ...input, ipBucket: requestBucket(c, deps.trustedProxyCidrs ?? []) });
    if ('code' in result) {
      if (result.retryAfter) c.header('Retry-After', String(result.retryAfter));
      const message = result.code === 'UNAUTHENTICATED' ? FAILED : '请稍后再试';
      return errorResponse(c, result.code as ErrorCode, message, result.details);
    }
    // 设计 §7.1：生产用 __Host- 前缀（无 Domain、Path=/、Secure），开发 / 测试无 Secure
    const name = sessionCookieName(production);
    const attrs = ['Path=/', 'HttpOnly', ...(production ? ['Secure'] : []), 'SameSite=Strict'];
    if (result.maxAge !== undefined) attrs.push(`Max-Age=${result.maxAge}`);
    c.header('Set-Cookie', `${name}=${result.token}; ${attrs.join('; ')}`);
    return c.json({ expiresAt: result.expiresAt });
  };
}
