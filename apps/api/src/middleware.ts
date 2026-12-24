import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { errorResponse } from './errors.js';
import { DEV_ENVS } from './identity-config.js';
import { SESSION_COOKIE_DEVELOPMENT, SESSION_COOKIE_PRODUCTION } from './modules/auth/session-cookie.js';

/** 请求体默认上限 32KB（AGENTS.md §10「请求」）。个别接口可在路由上另挂更大的 bodyLimit。 */
export const DEFAULT_BODY_LIMIT = 32 * 1024;

/**
 * HTTP 入口容量（交给 @hono/node-server → node:http createServer）。请求行 + 请求头上限 32KB：
 * “导出已选”最多 500 个对象 ID 走 GET 查询串（F-474-7c，设计 §4.2），按 URLSearchParams 编码
 * （36 字节 UUID × 500 + “%2C”分隔 × 499 + 路径）约 19,540 字节，超过 Node 默认 16KB；余下约 13KB 留给
 * Cookie、身份头等常规请求头。
 */
export const HTTP_SERVER_OPTIONS = { maxHeaderSize: 32 * 1024 } as const;

const METHODS_WITH_BODY = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** 写请求只接受 JSON（AGENTS.md §10「请求」）；无请求体的 DELETE 放行。 */
export const requireJson: MiddlewareHandler = async (c, next) => {
  if (METHODS_WITH_BODY.has(c.req.method)) {
    const hasBody = c.req.header('content-length') !== '0' && c.req.raw.body !== null;
    const contentType = c.req.header('content-type') ?? '';
    if (hasBody && !/^application\/json(;|$)/i.test(contentType)) {
      return errorResponse(c, 'UNSUPPORTED_MEDIA_TYPE', '只接受 application/json 请求体');
    }
  }
  await next();
};

/** 个别接口放宽的请求体上限（AGENTS.md §10「个别接口按需放宽」）：按方法 + 完整路径匹配，仍有上限。 */
export interface BodyLimitOverride {
  readonly method: string;
  readonly path: RegExp;
  readonly maxSize: number;
}

const sizedLimit = (maxSize: number): MiddlewareHandler =>
  bodyLimit({
    maxSize,
    onError: (c) => errorResponse(c, 'PAYLOAD_TOO_LARGE', `请求体超过 ${maxSize} 字节上限`),
  });

/** 全局请求体上限；命中 overrides 的接口改用其各自的上限（其余接口仍为默认 32KB）。 */
export const limitBody = (
  maxSize: number = DEFAULT_BODY_LIMIT,
  overrides: readonly BodyLimitOverride[] = [],
): MiddlewareHandler => {
  const fallback = sizedLimit(maxSize);
  const special = overrides.map((o) => ({ ...o, handler: sizedLimit(o.maxSize) }));
  return (c, next) => {
    const override = special.find((o) => o.method === c.req.method && o.path.test(c.req.path));
    return (override?.handler ?? fallback)(c, next);
  };
};

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SESSION_COOKIES = new Set([SESSION_COOKIE_PRODUCTION, SESSION_COOKIE_DEVELOPMENT]);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** 网址的 origin；不是网址（或 origin 为 "null"）时返回 undefined。 */
function originOf(url: string | undefined): string | undefined {
  try {
    const origin = new URL(url ?? '').origin;
    return origin === 'null' ? undefined : origin;
  } catch {
    return undefined;
  }
}

// 只看名称：同名 Cookie 不论取值都按带会话处理，宁可多校验
const hasSessionCookie = (header: string | undefined) =>
  (header ?? '').split(';').some((pair) => SESSION_COOKIES.has(pair.split('=', 1)[0]!.trim()));

/**
 * B-01 同源校验（设计 §7.2）：带会话 Cookie 的非安全方法，以及 /api/auth/* 下全部非安全方法（防登录 CSRF）。
 * 有 Origin 时须等于允许来源；缺 Origin 时 Sec-Fetch-Site 须为 same-origin / none；两者都没有就拒绝。
 * 允许来源：生产为 PUBLIC_BASE_URL 的 origin，缺值或不是网址一律拒绝（fail-closed）；开发 / 测试为回环 origin（端口不限）。
 */
export function requireSameOrigin(publicBaseUrl: string | undefined): MiddlewareHandler {
  const production = !DEV_ENVS.has(process.env['NODE_ENV'] ?? '');
  const allowed = originOf(publicBaseUrl);
  const accepts = (origin: string) =>
    production
      ? allowed !== undefined && origin === allowed
      : originOf(origin) === origin && LOOPBACK_HOSTS.has(new URL(origin).hostname);
  return async (c, next) => {
    const guarded = c.req.path.startsWith('/api/auth/') || hasSessionCookie(c.req.header('cookie'));
    if (guarded && !SAFE_METHODS.has(c.req.method)) {
      const origin = c.req.header('origin');
      const site = c.req.header('sec-fetch-site');
      const sameOrigin = origin === undefined ? site === 'same-origin' || site === 'none' : accepts(origin);
      if (!sameOrigin || (production && allowed === undefined)) {
        return errorResponse(c, 'FORBIDDEN', '请求来源不符', { reason: 'ORIGIN_MISMATCH' });
      }
    }
    await next();
  };
}
