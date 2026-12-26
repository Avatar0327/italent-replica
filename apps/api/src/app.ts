import { registerContractRoutes } from './modules/contracts/routes.js';
import { ESIGN_BODY_LIMITS, registerESignRoutes } from './modules/esign/routes.js';
import { registerInsuranceRoutes } from './modules/insurance/routes.js';
import { registerHrAnalysisRoutes } from './modules/hr-analysis/routes.js';
import { registerCollectionTasks } from './modules/onboarding/collection-task-routes.js';
import { registerPreparationConfig } from './modules/onboarding/preparation-config-routes.js';
import { registerPreparationWork } from './modules/onboarding/preparation-work-routes.js';
import { registerCollectionConfig } from './modules/onboarding/collection-config-routes.js';
import { registerMaterialConfig } from './modules/onboarding/material-config-routes.js';
import { registerMaterialWork } from './modules/onboarding/material-work-routes.js';
import { registerIntegrationPoolRoutes } from './modules/onboarding/integration-pool-routes.js';
import { registerWelcomeRoutes } from './modules/onboarding/welcome-routes.js';
import { registerIntegrationSchemeRoutes } from './modules/onboarding/integration-schemes-routes.js';
import { registerQrCodes } from './modules/onboarding/codes-routes.js';
import { createAddAuth, type AddAuthDelivery, type AddAuthPorts } from './modules/onboarding/add-auth.js';
import { registerIntegrationViewRoutes } from './modules/onboarding/integration-views-routes.js';
import { registerMyIntegrationRoutes } from './modules/onboarding/integration-task-routes.js';
import { registerOnboardingContract } from './modules/onboarding/entry-lifecycle.js';
import { registerOfferRoutes } from './modules/offer/routes.js';
import { registerEmployeeSelfServiceRoutes } from './modules/employee-self-service/routes.js';
import { registerHrDashboardRoutes } from './modules/analytics/hr-dashboard-routes.js';
import { registerHrProcessDashboardRoutes } from './modules/analytics/hr-process-dashboard-routes.js';
import { registerHrStructureRoutes } from './modules/analytics/hr-structure-routes.js';
import { registerContractBoardRoutes } from './modules/analytics/contract-board-routes.js';
import { registerHrMovementRoutes } from './modules/analytics/hr-movement-routes.js';
import { registerTeamDashboardRoutes } from './modules/analytics/team-dashboard-routes.js';
import { registerOrgAdjustmentRoutes } from './modules/org-adjustment/routes.js';
import { registerDutyTransferRoutes } from './modules/duty-transfer/routes.js';
import type { Db } from '@italent/db';
import { EXIT_IMPORT_BODY_LIMIT } from '@italent/domain';
import { Hono } from 'hono';
import type { Authorizer } from './authorization.js';
import { errorResponse, handleError } from './errors.js';
import { readinessProbe } from './readiness.js';
import { denyAllIdentity, type IdentityResolver } from './identity.js';
import { DEFAULT_BODY_LIMIT, limitBody, requireJson, requireSameOrigin } from './middleware.js';
import type { TenantRouteDeps, TenantRouteModule } from './routes.js';
import { type TenantEnv, tenantContext } from './tenant-context.js';
import { registerTenantSettingRoutes } from './modules/tenant-settings/routes.js';
import {
  createPermissionAuthorizer,
  PERMISSION_BODY_LIMITS,
  registerPermissionRoutes,
} from './modules/permission/index.js';
import { registerOrgRoutes } from './modules/org/routes.js';
import { registerJobEstablishmentRoutes } from './modules/job/register.js';
import { registerPersonnelRoutes } from './modules/personnel/routes.js';
import { registerImportRoutes } from './modules/employment/import-routes.js';
import { registerEmploymentRoutes } from './modules/employment/routes.js';
import { registerApprovalRoutes } from './modules/approval/routes.js';
import { createPlatformRouter } from './modules/platform/routes.js';
import { auditRequestContext } from './audit/request-context.js';
import { registerAuditRoutes } from './audit/routes.js';
import { registerSurvey360Routes } from './modules/survey360/routes.js';
import { captureCommandFailures } from './audit/capture.js';
import { ROOT_POLICIES, tenantPolicyTable } from './app-policy.js';
import { type OpsMetricsConfig, opsDbMetricsHandler } from './ops/metrics.js';
import { policed, type PolicyTable, useMiddleware, verifyRouteDeclarations } from './route-policy/index.js';
import { type AuthDeps, loginHandler } from './modules/auth/routes.js';
import { logoutHandler, sessionHandler } from './modules/auth/session-routes.js';
import { registerTalentRoutes } from './modules/talent/routes.js';
import { MODEL_IMAGE_BODY_LIMIT } from './modules/talent/model-image-format.js';
import { registerIdpRoutes } from './modules/idp/routes.js';
import { registerQualificationRoutes } from './modules/qualification/routes.js';
import { registerEvaluationRoutes } from './modules/evaluation/routes.js';
import { ATTACHMENT_BODY_LIMIT, registerAttachmentRoutes } from './modules/attachments/routes.js';
import { registerAvatarRoutes } from './modules/avatar/routes.js';
import { registerCommandResultRoutes } from './modules/command-result/routes.js';
import { registerTalentReviewRoutes } from './modules/talent-review/routes.js';
import { registerSuccessionRoutes } from './modules/succession/routes.js';
import { assertFormulaBindingCapabilities } from './modules/talent-review/formula-binding-capabilities.js';
import { resolveFormulaIdBinding } from './modules/talent-review/formula-binding-switch.js';

/** 租户业务模块：新模块只在此追加一行注册，不改其他装配逻辑。 */
const TENANT_MODULES: readonly TenantRouteModule[] = [
  registerTenantSettingRoutes, // R1-T00 两层配置
  registerPermissionRoutes, // R1-T01 权限模型
  registerOrgRoutes, // R1-T03 多维组织
  registerJobEstablishmentRoutes, // R1-T04 职务体系与编制
  registerOnboardingContract, // BE-16 事务端口装配
  registerCollectionConfig, // BE-16 采集配置
  registerMaterialConfig, // BE-16 材料规则和清单
  registerMaterialWork,
  registerPreparationConfig, // BE-16 准备配置
  registerCollectionTasks, // BE-16 采集任务
  registerPreparationWork, // BE-16 准备办理
  registerIntegrationPoolRoutes, // BE-16 16b-0 融入任务池
  registerIntegrationSchemeRoutes, // BE-16 16b-1 融入方案
  registerQrCodes, // BE-16 16a-6a 扫码管理（二维码、添加方案、公共说明页）
  registerIntegrationViewRoutes, // BE-16 16b-2 融入计划只读与五视图
  registerMyIntegrationRoutes,
  registerWelcomeRoutes, // BE-16 16a-7 欢迎信与手册
  registerImportRoutes,
  registerEmploymentRoutes, // R1-T05 任职记录版本链
  registerPersonnelRoutes, // R1-T12 人员信息与子集
  registerApprovalRoutes, // R1-T07 审批中心
  registerContractRoutes, // R2-T06 合同协议
  registerOfferRoutes, // R2 BE-14a Offer 管理
  registerEmployeeSelfServiceRoutes, // R1-T13 员工自助，仅本人
  registerHrAnalysisRoutes, // R2 BE-12a 人事分析（时点员工花名册）
  registerAuditRoutes, // R1-T16 审计日志
  registerSurvey360Routes, // R3-T03 360 度评估（含 /api/survey360/link 链接作答）
  registerTalentRoutes, // R3-T01 人才标准与指标库（TalentCenter）
  registerIdpRoutes, // R3-T07 个人发展计划（IDP）
  registerQualificationRoutes, // R3-T02 任职资格配置（Qualification）
  registerEvaluationRoutes, // R3-T02 人才评定配置（TEvaluation；B1a 活动类型）
  registerAvatarRoutes, // F-058 账号头像与人员只读引用
  registerAttachmentRoutes, // F-479 通用附件（S1：离职手写申请）
  registerCommandResultRoutes, // F-120 本人命令结果只读回查
  registerTalentReviewRoutes, // R3-T04 人才盘点（TalentReview；PR-A 准备度字典）
  registerSuccessionRoutes, // R3-T05 继任管理（SuccessionAndDevelopment；契约 PR 只占装配位）
  registerHrDashboardRoutes, // R2-T10 BE-12b 人事分析：人事看板
  registerHrProcessDashboardRoutes, // R2 BE-13c 人事分析：人事流程看板
  registerHrStructureRoutes, // R2-T10 BE-13a 人事分析：人员结构分析、员工结构报表
  registerContractBoardRoutes, // R2-T10 BE-13a 人事分析：合同情况
  registerHrMovementRoutes, // R2-T10 BE-13b 人事分析：人员流动分析、流动情况报表
  registerTeamDashboardRoutes, // F-467 团队人事看板（负责部门 + 汇报关系，DEC-763③）
  registerOrgAdjustmentRoutes, // R2-T08 组织调整审批（BE-10b1 头字段与调整范围）
  registerDutyTransferRoutes, // R2-T09a 职责转交菜单
  registerESignRoutes, // F-481 调动电子签署（S1：模板库、场景设置）
  registerInsuranceRoutes, // F-474-8c-2b 社保原值与候选读取（只读）
];

export interface AppDeps {
  readonly imports?: TenantRouteDeps['imports'];
  /** B-01 正式登录的口令与限频配置；缺省读环境变量（pepper 缺失时登录一律 401）。 */
  readonly auth?: AuthDeps;
  /** 不传则 /readyz 返回 503，不挂载租户和平台接口。/healthz 始终只报告进程存活。 */
  readonly db?: Db;
  /** 身份解析；缺省谁都不认（401）。生产实现由 B-01 提供，见 identity.ts。 */
  readonly identity?: IdentityResolver;
  /** 授权钩子；缺省按权限模型判定（R1-T01），无数据库时一律拒绝。测试可注入替身。 */
  readonly authorize?: Authorizer | undefined;
  readonly clock?: () => Date;
  readonly onboardingAddAuth?: AddAuthDelivery;
  /** 额外的租户路由模块（后续业务模块、测试夹具）。 */
  readonly tenantRoutes?: readonly TenantRouteModule[];
  /** 额外租户路由模块的声明登记表（F-039）：每条注册都必须在表里有声明，否则 createApp 抛错。 */
  readonly routePolicies?: readonly PolicyTable[];
  /**
   * F-082 总开关覆盖（契约 §10）：缺省取 FORMULA_ID_BINDING_DEFAULT。只允许测试通过依赖注入覆盖，且只能作用于
   * useTestDb() 建的隔离测试库，否则 createApp 抛错。
   */
  readonly formulaIdBinding?: boolean;
  /** 甲-5c 数据库指标端点的运维令牌与连接池上限；不配令牌则端点一律 401。 */
  readonly opsMetrics?: OpsMetricsConfig;
  /** PUBLIC_BASE_URL：生产同源校验的允许来源取其 origin，缺值时一律拒绝（B-01 §7.2）；开发 / 测试不用。 */
  readonly publicBaseUrl?: string | undefined;
}

// 默认 32KB 之外放宽的接口（各自仍有上限）；createApp 里 limitBody 使用
const BODY_LIMIT_EXCEPTIONS = [
  ...PERMISSION_BODY_LIMITS,
  // F-326 §4.2：公共变量描述 32766 个 UTF-16 码元，良构文本最坏约 98KB。
  { method: 'POST', path: /^\/api\/tenant\/approval\/variables$/, maxSize: 128 * 1024 },
  // F-326 §4.2：编辑同样放宽到 128KiB，启停仍走默认 32KB。
  { method: 'PATCH', path: /^\/api\/tenant\/approval\/variables\/[^/]+$/, maxSize: 128 * 1024 },
  // F-326 §4.2：500 行、15 列、20000 个 UUID 的标准 JSON 最坏约 0.89 MB。
  { method: 'PUT', path: /^\/api\/tenant\/approval\/matrices\/[^/]+\/structure$/, maxSize: 1024 * 1024 },
  ...ESIGN_BODY_LIMITS, // F-481：模板正文 ≤20000 字，上限 128KB
  // DEC-422：继任规则保存放宽到 64KB；B2b 等级复用同一例外，其余接口仍为 32KB。
  { method: 'POST', path: /^\/api\/tenant\/succession\/populations$/, maxSize: 64 * 1024 },
  { method: 'PUT', path: /^\/api\/tenant\/succession\/populations\/[^/]+$/, maxSize: 64 * 1024 },
  { method: 'POST', path: /^\/api\/tenant\/succession\/(risk|health)-levels$/, maxSize: 64 * 1024 },
  { method: 'PUT', path: /^\/api\/tenant\/succession\/(risk|health)-levels\/(?!order$)[^/]+$/, maxSize: 64 * 1024 },
  // F-479：附件上传 10MiB 原文的 base64（≈13.4MB）+ 余量；其余附件接口仍为 32KB
  {
    method: 'POST',
    path: /^\/api\/tenant\/attachments\/[^/]+\/upload$/,
    maxSize: ATTACHMENT_BODY_LIMIT,
  },
  {
    method: 'POST',
    path: /^\/api\/tenant\/onboarding\/entries\/[^/]+\/materials\/[^/]+\/attachments\/[^/]+\/upload$/,
    maxSize: ATTACHMENT_BODY_LIMIT,
  },
  // F-361②（F-479 §10）：人员子集附件上传，上限同上
  {
    method: 'POST',
    path: /^\/api\/tenant\/personnel\/employees\/[^/]+\/subsets\/[^/]+\/attachments\/[^/]+\/upload$/,
    maxSize: ATTACHMENT_BODY_LIMIT,
  },
  {
    method: 'POST',
    path: /^\/api\/tenant\/account\/avatar\/attachments\/[^/]+\/upload$/,
    maxSize: MODEL_IMAGE_BODY_LIMIT,
  },
  {
    method: 'POST',
    path: /^\/api\/tenant\/talent\/criteria\/[^/]+\/model-image\/attachments\/[^/]+\/upload$/,
    maxSize: MODEL_IMAGE_BODY_LIMIT,
  },
  {
    method: 'POST',
    path: /^\/api\/tenant\/contracts\/imports(?:\/(?:preview|errors))?$/,
    maxSize: 16 * 1024 * 1024,
  },
  { method: 'POST', path: /^\/api\/tenant\/contracts\/batch$/, maxSize: 1024 * 1024 },
  { method: 'PUT', path: /^\/api\/tenant\/imports\/batches\/[^/]+\/decisions$/, maxSize: EXIT_IMPORT_BODY_LIMIT },
  { method: 'POST', path: /^\/api\/tenant\/imports\/batches\/[^/]+\/execute$/, maxSize: EXIT_IMPORT_BODY_LIMIT },
  { method: 'POST', path: /^\/api\/tenant\/employment\/exits\/import$/, maxSize: EXIT_IMPORT_BODY_LIMIT },
];

export function createApp(deps: AppDeps = {}): Hono & { readonly onboardingAddAuth?: AddAuthPorts } {
  const formulaIdBinding = resolveFormulaIdBinding(deps);
  // F-082 契约 §10：开关打开时前置能力（items 投影、响应 / 重放投影、审计裁剪）任一未登记即拒绝启动
  if (formulaIdBinding) assertFormulaBindingCapabilities();
  const app = new Hono();
  // F-039：根路由器套登记表，每条注册与中间件都登记，createApp 末尾校验「缺失即失败」并封闭
  const root = policed(app, ROOT_POLICIES);

  // 审计的请求来源（IP、终端、来源页面、TraceID，R1-T16）：最先挂载，失败的请求同样带 TraceID
  useMiddleware(root, '*', auditRequestContext(deps.clock ?? (() => new Date())), 'auditRequestContext');
  useMiddleware(root, '*', requireJson, 'requireJson');
  // 默认 32KB；只有登记的个别接口放宽且仍有上限（身份对象权限整对象替换，见 permission/routes.ts）
  useMiddleware(root, '*', limitBody(DEFAULT_BODY_LIMIT, BODY_LIMIT_EXCEPTIONS), 'limitBody');
  // B-01 §7.2：带会话 Cookie 的写请求与 /api/auth/* 写请求必须同源（防 CSRF 与登录 CSRF）
  useMiddleware(root, '/api/*', requireSameOrigin(deps.publicBaseUrl), 'requireSameOrigin');

  const ready = readinessProbe(deps.db);
  root.get('/healthz', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ status: 'ok' });
  });
  root.get('/readyz', async (c) => {
    c.header('Cache-Control', 'no-store');
    return (await ready()) ? c.json({ status: 'ok' }) : errorResponse(c, 'SERVICE_UNAVAILABLE', '服务未就绪');
  });

  // 甲-5c：运维令牌鉴权在处理函数内完成，不经租户 / 平台身份中间件
  root.get('/ops/metrics/db', opsDbMetricsHandler(deps.db, deps.opsMetrics));

  root.post('/api/auth/login', loginHandler(deps.db, deps.auth));
  root.post('/api/auth/logout', logoutHandler(deps.db, deps.auth));
  root.get('/api/auth/session', sessionHandler(deps.db, deps.auth));
  if (deps.db) {
    root.route('/', createTenantRouter(deps.db, deps, formulaIdBinding));
    // 平台运营层（R1-T17）：只认平台运营身份，与租户上下文和租户内权限互不相通
    root.route(
      '/',
      createPlatformRouter(deps.db, deps.identity ?? denyAllIdentity, deps.clock ?? (() => new Date()), {
        formulaIdBinding,
      }),
    );
  }

  app.notFound((c) => errorResponse(c, 'NOT_FOUND', '接口不存在'));
  app.onError(handleError);
  // 缺失声明即失败（DEC-300 / DEC-303）：任何未声明、别名或未登记中间件都在这里抛错，应用无法启动
  verifyRouteDeclarations(app);
  if (deps.db && deps.onboardingAddAuth) {
    return Object.assign(app, {
      onboardingAddAuth: createAddAuth(deps.db, deps.clock ?? (() => new Date()), deps.onboardingAddAuth),
    });
  }
  return app;
}

function createTenantRouter(db: Db, deps: AppDeps, formulaIdBinding: boolean): Hono<TenantEnv> {
  const routeDeps: TenantRouteDeps = {
    imports: deps.imports,
    db,
    authorize: deps.authorize ?? createPermissionAuthorizer(db, undefined, deps.clock),
    clock: deps.clock ?? (() => new Date()),
    formulaIdBinding,
  };
  const router = policed(new Hono<TenantEnv>(), tenantPolicyTable(deps.routePolicies));
  // 所有租户接口都在 /api/tenant/ 之下，每次请求都重验身份、成员关系与租户状态
  useMiddleware(router, '/api/tenant/*', tenantContext(db, deps.identity ?? denyAllIdentity), 'tenantContext');
  // 身份与租户确认后，兜底记录执行器之前被拒绝的写命令（R1-T16 第二轮 P2-7）
  useMiddleware(router, '/api/tenant/*', captureCommandFailures(db), 'captureCommandFailures');
  for (const register of [...TENANT_MODULES, ...(deps.tenantRoutes ?? [])]) register(router, routeDeps);
  return router;
}
