/** B-01 会话 Cookie 名（设计 §7.1）：生产用 __Host- 前缀，开发 / 测试无前缀。S1c-1a 与 S1c-1b 共用，两片内容逐字一致。 */
export const SESSION_COOKIE_PRODUCTION = '__Host-italent_session';
export const SESSION_COOKIE_DEVELOPMENT = 'italent_session';

export function sessionCookieName(production: boolean): string {
  return production ? SESSION_COOKIE_PRODUCTION : SESSION_COOKIE_DEVELOPMENT;
}
