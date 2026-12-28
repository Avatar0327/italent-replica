/**
 * 应用级登记表（F-039 PR-A）：根路由器的健康探针，以及直接挂在租户路由器上的模块登记表的合并。
 * 子应用（employment / approval / contracts / self-service / survey360 两个）在各自路由文件里经 policedSub 套自己的表；
 * 平台路由器在 modules/platform/routes.ts 套 PLATFORM_POLICIES。新模块：写好 policy.ts 后在这里追加一行。
 */
import { AUDIT_POLICIES } from './audit/policy.js';
import { HR_DASHBOARD_POLICIES } from './modules/analytics/hr-dashboard-policy.js';
import { HR_PROCESS_DASHBOARD_POLICIES } from './modules/analytics/hr-process-dashboard-policy.js';
import { CONTRACT_BOARD_POLICIES, HR_STRUCTURE_POLICIES } from './modules/analytics/hr-structure-policy.js';
import { HR_MOVEMENT_POLICIES } from './modules/analytics/hr-movement-policy.js';
import { TEAM_DASHBOARD_POLICIES } from './modules/analytics/team-dashboard-policy.js';
import { ORG_ADJUSTMENT_POLICIES } from './modules/org-adjustment/policy.js';
import { DUTY_TRANSFER_POLICIES } from './modules/duty-transfer/policy.js';
import { ESIGN_POLICIES } from './modules/esign/policy.js';
import { INSURANCE_POLICIES } from './modules/insurance/policy.js';
import { ATTACHMENT_POLICIES } from './modules/attachments/policy.js';
import { AVATAR_POLICIES } from './modules/avatar/policy.js';
import { COMMAND_RESULT_POLICIES } from './modules/command-result/policy.js';
import { EVALUATION_POLICIES } from './modules/evaluation/policy.js';
import { ESTABLISHMENT_POLICIES } from './modules/establishment/policy.js';
import { HR_ANALYSIS_POLICIES } from './modules/hr-analysis/policy.js';
import { IDP_POLICIES } from './modules/idp/policy.js';
import { JOB_POLICIES } from './modules/job/policy.js';
import { ORG_POLICIES } from './modules/org/policy.js';
import { PERMISSION_POLICIES } from './modules/permission/policy.js';
import { PERSONNEL_POLICIES } from './modules/personnel/policy.js';
import { QUALIFICATION_POLICIES } from './modules/qualification/policy.js';
import { TALENT_POLICIES } from './modules/talent/policy.js';
import { TALENT_REVIEW_POLICIES } from './modules/talent-review/policy.js';
import { SUCCESSION_POLICIES } from './modules/succession/policy.js';
import { TENANT_SETTING_POLICIES } from './modules/tenant-settings/policy.js';
import { defineTable, mergeTables, type PolicyTable } from './route-policy/index.js';
import {
  admin,
  any,
  listScope,
  member,
  noFields,
  none,
  NOT_FOUND,
  own,
  projector,
  publicRoute,
  write,
} from './route-policy/presets.js';

const fields = projector('imports.results', 'imports.batch');
const submitter = own({ predicate: 'imports.submitter', guards: ['imports.kind'], denied: NOT_FOUND, fields });
const overwriteFields = projector('audit.visibility', 'imports.overwrites');
const importCommand = (controls: readonly string[]) =>
  own({
    predicate: 'imports.submitter',
    guards: ['imports.kind'],
    denied: NOT_FOUND,
    fields: noFields('仅返回批次号、状态和版本'),
    write: write(
      'body',
      none('命令内按当前提交人和类型权限复核，批次与勾选同一事务'),
      none('回执仅含批次号、状态和版本'),
      { commandOnly: true, controls, preconditions: ['requireImportBatch'] },
    ),
  });
const IMPORT_POLICIES = defineTable('imports', {
  'PUT /api/tenant/imports/batches/:id/decisions': importCommand(['revision', 'decisions', 'fillRemaining']),
  'POST /api/tenant/imports/batches/:id/execute': importCommand(['revision']),
  'GET /api/tenant/imports/batches': member('仅列本人当前可读的批次', fields, { optional: { batch: submitter } }),
  'GET /api/tenant/imports/batches/:id/error-file': submitter,
  'GET /api/tenant/imports/batches/:id/receipt-file': submitter,
  'GET /api/tenant/imports/batches/:id/source-file': submitter,
  'GET /api/tenant/imports/batches/:id/rows': submitter,
  'GET /api/tenant/imports/batches/:id/overwrites': any([
    own({ predicate: 'imports.submitter', guards: ['imports.kind'], denied: NOT_FOUND, fields: overwriteFields }),
    admin('audit_log', {
      scope: listScope('audit.visibility'),
      guards: ['imports.kind'],
      fields: overwriteFields,
    }),
  ]),
});

export const ROOT_POLICIES = defineTable('root', {
  // 健康检查无数据、无租户；公开路由必须带 guards，这里为空并写明原因（DEC-291 Q2）
  'GET /healthz': publicRoute('健康检查只返回 { status }，不读任何租户数据，故 guards 为空', 'DEC-291 Q2', []),
  'GET /readyz': publicRoute('只核对迁移台账，不读租户数据，不返回故障详情，故 guards 为空', 'DEC-291 Q2', []),
  'GET /ops/metrics/db': publicRoute(
    '运维令牌（Bearer）鉴权，只返回连接池计数，不读租户数据；令牌缺失 / 错误 / 未配置一律 401',
    'DEC-1259 甲-5c',
    ['ops.metricsToken'],
  ),
  'POST /api/auth/login': publicRoute(
    '正式登录入口：未认证访问，凭据在处理函数内校验；失败一律同形 401，限频与锁定由 T1 预留落定',
    'DEC-1402',
    ['auth.login'],
    {
      write: write(
        none('登录请求体含凭据，不提取业务字段'),
        none('无业务写足迹：只写限频计数、会话行与关键安全事件（DEC-377④）'),
        none('回执只有过期时间与会话 Cookie，不含业务数据'),
        {
          ledger: 'none',
          ledgerReason: '认证入口不走命令台账（DEC-377③，设计 §4.8）：台账会留存凭据；结果未知时重新登录',
        },
      ),
    },
  ),
  'POST /api/auth/logout': publicRoute(
    '登出：只撤销 Cookie 令牌对应的有效会话，任何情况一律 204',
    'DEC-1433',
    ['auth.session'],
    {
      write: write(
        none('登出不带业务字段'),
        none('无业务写足迹：只撤销本会话并写 logout 安全事件'),
        none('204 无内容'),
        {
          ledger: 'none',
          ledgerReason: '认证入口不走命令台账（DEC-377③）：结果未知时按 GET /api/auth/session 回查会话状态',
        },
      ),
    },
  ),
  'GET /api/auth/session': publicRoute('会话资料：处理函数内准入，只回本人', 'DEC-1433', ['auth.session']),
});

/** 直接挂在租户路由器上的模块登记表（含测试夹具追加的表）；键重叠在合并时报错。 */
export function tenantPolicyTable(extra: readonly PolicyTable[] = []): PolicyTable {
  return mergeTables('tenant', [
    TENANT_SETTING_POLICIES,
    PERMISSION_POLICIES,
    ORG_POLICIES,
    JOB_POLICIES,
    ESTABLISHMENT_POLICIES,
    PERSONNEL_POLICIES,
    HR_ANALYSIS_POLICIES,
    IMPORT_POLICIES,
    AUDIT_POLICIES,
    TALENT_POLICIES,
    IDP_POLICIES,
    AVATAR_POLICIES,
    ATTACHMENT_POLICIES,
    COMMAND_RESULT_POLICIES,
    TALENT_REVIEW_POLICIES,
    QUALIFICATION_POLICIES,
    EVALUATION_POLICIES,
    SUCCESSION_POLICIES,
    HR_DASHBOARD_POLICIES,
    HR_PROCESS_DASHBOARD_POLICIES,
    HR_STRUCTURE_POLICIES,
    CONTRACT_BOARD_POLICIES,
    HR_MOVEMENT_POLICIES,
    TEAM_DASHBOARD_POLICIES,
    ORG_ADJUSTMENT_POLICIES,
    DUTY_TRANSFER_POLICIES,
    ESIGN_POLICIES,
    INSURANCE_POLICIES,
    ...extra,
  ]);
}
