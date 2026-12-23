import { isIP } from 'node:net';
import { readPeppers } from './modules/auth/login-config.js';
import { readThrottleKey } from './modules/auth/login-throttle.js';
import { secretEnv } from './secret-env.js';

export const DEV_ENVS: ReadonlySet<string> = new Set(['development', 'test']);
export const MIN_SECRET_LENGTH = 32;
const LOCAL_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

function productionProblems(env: NodeJS.ProcessEnv, errors: string[]) {
  if (secretEnv('DEV_IDENTITY_SECRET', env) !== undefined) errors.push('禁止设置 DEV_IDENTITY_SECRET');
  if (env.DEV_IDENTITY_LOCAL !== undefined) errors.push('禁止设置 DEV_IDENTITY_LOCAL');
  const missing = [];
  if (!readPeppers(env)) missing.push('AUTH_PASSWORD_PEPPERS', 'AUTH_PASSWORD_PEPPER_CURRENT');
  if (!readThrottleKey(env)) missing.push('AUTH_THROTTLE_KEY');
  if (missing.length) errors.push('未配置真实身份认证：' + missing.join('、'));
  const base = env.PUBLIC_BASE_URL;
  if (!base || !URL.canParse(base) || new URL(base).protocol !== 'https:') errors.push('PUBLIC_BASE_URL 必须为 HTTPS');
}

/** B-01 §7.1、§9：先于数据库初始化，只报告键名，不传出底层解析异常或配置值。 */
export function checkIdentityConfig(env: NodeJS.ProcessEnv) {
  const hostname = env.HOST ?? '127.0.0.1';
  const errors: string[] = [];
  const production = !DEV_ENVS.has(env.NODE_ENV ?? '');
  const local = env.DEV_IDENTITY_LOCAL === '1';
  if (hostname !== 'localhost' && !isIP(hostname)) errors.push('HOST 须为 IP 字面量或 localhost');
  if (production) productionProblems(env, errors);
  else {
    const secret = secretEnv('DEV_IDENTITY_SECRET', env);
    if ((env.NODE_ENV === 'development' || local || secret !== undefined) && (secret?.length ?? 0) < MIN_SECRET_LENGTH)
      errors.push('DEV_IDENTITY_SECRET 缺失或不足 32 字符');
    if (local && !LOCAL_HOSTS.has(hostname)) errors.push('DEV_IDENTITY_LOCAL 只允许回环 HOST');
  }
  if (errors.length) throw new Error('B-01 身份配置无效：' + errors.join('；'));
  // B-01 §9：代签时不能把 localhost 的监听范围交给系统解析。
  return { hostname: local && hostname === 'localhost' ? '127.0.0.1' : hostname, production, local };
}
