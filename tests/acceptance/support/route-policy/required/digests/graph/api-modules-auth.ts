/**
 * 直接依赖图：区域 api-modules-auth（节点 → 直接依赖，字典序；同文件的依赖写作 #名字；没有依赖的叶子不登记）。
 * 生成文件（F-072）：改源码后用 `ROUTE_POLICY_UPDATE_DIGESTS=1` 重算，不要手改；冲突时取任一侧后重算。
 */
import type { Graph } from '../../../evidence-graph.js';

export const GRAPH: Graph = {
  'apps/api/src/modules/auth/login-config.ts#readPeppers': ['#MIN_PEPPER_BYTES', '#VERSION'],
  'apps/api/src/modules/auth/login-throttle.ts#createLoginThrottle': [
    '#BUSY',
    '#Denied',
    '#LIMITS',
    '#active',
    '#fallbackKey',
    '#read',
    '#readThrottleKey',
    '#response',
  ],
  'apps/api/src/modules/auth/login-throttle.ts#response': ['#BUSY'],
  'apps/api/src/modules/auth/login.ts#call': ['#rows'],
  'apps/api/src/modules/auth/login.ts#createLogin': [
    'apps/api/src/modules/auth/login-config.ts#CURRENT_SCRYPT',
    'apps/api/src/modules/auth/login-config.ts#readPeppers',
    'apps/api/src/modules/auth/login-throttle.ts#createLoginThrottle',
    '#Rollback',
    '#UNAUTHENTICATED',
    '#call',
    '#upgradeDigest',
    '#verifyTiers',
    '#warmDummies',
    'packages/domain/src/auth/login-name.ts#normalizeLoginName',
  ],
  'apps/api/src/modules/auth/login.ts#upgradeDigest': [
    '#call',
    '#same',
    'apps/api/src/modules/survey360/credentials.ts#hashPassword',
    'apps/api/src/modules/survey360/credentials.ts#parseDigest',
  ],
  'apps/api/src/modules/auth/login.ts#verifyTiers': [
    '#same',
    'apps/api/src/modules/survey360/credentials.ts#parseDigest',
    'apps/api/src/modules/survey360/credentials.ts#verifyPassword',
    'packages/domain/src/auth/login-name.ts#isLoginNameUsable',
  ],
  'apps/api/src/modules/auth/login.ts#warmDummies': ['apps/api/src/modules/survey360/credentials.ts#warmupHash'],
  'apps/api/src/modules/auth/routes.ts#loginHandler': [
    'apps/api/src/modules/auth/login.ts#createLogin',
    '#FAILED',
    '#body',
    'apps/api/src/modules/auth/session-cookie.ts#sessionCookieName',
    'apps/api/src/modules/survey360/client-ip.ts#requestBucket',
  ],
  'apps/api/src/modules/auth/session-cookie.ts#sessionCookieName': [
    '#SESSION_COOKIE_DEVELOPMENT',
    '#SESSION_COOKIE_PRODUCTION',
  ],
  'apps/api/src/modules/auth/session-resolver.ts#admitPlatformIn': ['#ISO', '#args', '#rows'],
  'apps/api/src/modules/auth/session-resolver.ts#createSessionIdentityResolver': ['#rows', '#sessionTokenHash'],
  'apps/api/src/modules/auth/session-resolver.ts#holdTenant': ['#args', '#checkOutcome', '#commandSessions', '#rows'],
  'apps/api/src/modules/auth/session-resolver.ts#lockMemberUsers': ['#commandSessions'],
  'apps/api/src/modules/auth/session-resolver.ts#recheckTenant': ['#checkOutcome', '#commandSessions', '#rows'],
  'apps/api/src/modules/auth/session-resolver.ts#sessionTokenHash': [
    'apps/api/src/modules/auth/session-cookie.ts#sessionCookieName',
    '#TOKEN',
  ],
  'apps/api/src/modules/auth/session-routes.ts#logoutHandler': [
    'apps/api/src/modules/auth/session-cookie.ts#sessionCookieName',
    'apps/api/src/modules/auth/session-resolver.ts#sessionTokenHash',
    '#resolverFor',
  ],
  'apps/api/src/modules/auth/session-routes.ts#profileIn': [
    'apps/api/src/modules/auth/session-resolver.ts#admitPlatformIn',
    'apps/api/src/modules/auth/session-resolver.ts#rows',
  ],
  'apps/api/src/modules/auth/session-routes.ts#resolverFor': [
    'apps/api/src/modules/auth/session-resolver.ts#createSessionIdentityResolver',
  ],
};
