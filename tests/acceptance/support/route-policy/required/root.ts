/**
 * 必需项表：根路由与平台运营（apps/api/src/app.ts、modules/platform/routes.ts）。
 * /healthz 和 /readyz 公开。平台中间件统一校验运营身份（边界探测已覆盖），处理函数内没有对象 / 按钮 / 范围判定，
 * 表项为空数组（审定：逐条读过 platform/routes.ts 的 9 个处理函数，只取 operatorOf 作台账操作人）。
 */
import type { Evidence, RequiredTable } from './types.js';

const METRICS = 'apps/api/src/ops/metrics.ts';
// 甲-5c：运维令牌守卫在处理函数里，常量时间比较在 opsTokenMatches
const OPS_TOKEN: Evidence[] = [
  {
    role: 'call',
    unit: `${METRICS}#opsDbMetricsHandler`,
    anchor: "if (!opsTokenMatches(c.req.header('authorization'), config.token)) {",
  },
  { role: 'impl', unit: `${METRICS}#opsTokenMatches`, anchor: "return configured && presented !== '' && equal;" },
];

const AUTH = 'apps/api/src/modules/auth';
// B-01：登录凭据校验在登录服务里；T1 预留 / 落定与 F-498 资格也在同一函数
const AUTH_LOGIN: Evidence[] = [
  { role: 'call', unit: `${AUTH}/routes.ts#loginHandler`, anchor: 'const result = await login({' },
  { role: 'impl', unit: `${AUTH}/login.ts#verifyTiers`, anchor: 'verified ||= real && ok;' },
];

// B-01 S1c-1a：登出只撤销持有令牌的有效会话；会话资料先在同一快照做会话准入，再读本人资料
const AUTH_LOGOUT: Evidence[] = [
  { role: 'call', unit: `${AUTH}/session-routes.ts#logoutHandler`, anchor: 'SELECT auth_logout(decode(' },
];
const AUTH_SESSION: Evidence[] = [
  { role: 'call', unit: `${AUTH}/session-routes.ts#profileIn`, anchor: 'await admitPlatformIn(tx, ref, now);' },
  { role: 'impl', unit: `${AUTH}/session-resolver.ts#admitPlatformIn`, anchor: 'FROM auth_admit_platform(' },
];

export const ROOT: RequiredTable = {
  'GET /healthz': [],
  'GET /readyz': [],
  // 甲-5c：运维令牌鉴权，处理函数只做令牌比较与计数查询，无对象 / 按钮 / 范围判定
  'GET /ops/metrics/db': [
    {
      perm: 'guard:ops.metricsToken',
      note: '运维令牌（Bearer）；不经成员 / 运营中间件，未配置令牌一律 401',
      at: OPS_TOKEN,
    },
  ],
  // B-01 S1b-2：未认证入口，凭据在处理函数内校验；无对象 / 按钮 / 范围判定
  'POST /api/auth/login': [{ perm: 'guard:auth.login', note: '凭据校验 + 限频锁定；失败一律同形 401', at: AUTH_LOGIN }],
  // B-01 S1c-1a：会话 Cookie 在处理函数内准入；无对象 / 按钮 / 范围判定
  'POST /api/auth/logout': [
    { perm: 'guard:auth.session', note: '只撤销令牌对应的有效会话；一律 204', at: AUTH_LOGOUT },
  ],
  'GET /api/auth/session': [{ perm: 'guard:auth.session', note: '会话无效 401；只回本人资料', at: AUTH_SESSION }],
  'POST /api/platform/users': [],
  'POST /api/platform/tenants': [],
  'GET /api/platform/command-failures': [],
  'GET /api/platform/tenants/:tenantId': [],
  'POST /api/platform/tenants/:tenantId/status': [],
  'POST /api/platform/tenants/:tenantId/standard-profiles/backfill': [],
  'POST /api/platform/tenants/:tenantId/seeds/backfill': [],
  // F-082（F082-5）：存量计算公式改绑；路由与声明只在总开关打开时存在（默认已打开）。同样只取 operatorOf 作台账操作人
  'POST /api/platform/tenants/:tenantId/talent-review/calc-formulas/rebind': [],
  'GET /api/platform/tenants/:tenantId/licenses': [],
  'PUT /api/platform/tenants/:tenantId/licenses/:licenseType': [],
};
