/**
 * 直接依赖图：区域 api-modules-command-result（节点 → 直接依赖，字典序；同文件的依赖写作 #名字；没有依赖的叶子不登记）。
 * 生成文件（F-072）：改源码后用 `ROUTE_POLICY_UPDATE_DIGESTS=1` 重算，不要手改；冲突时取任一侧后重算。
 */
import type { Graph } from '../../../evidence-graph.js';

export const GRAPH: Graph = {
  'apps/api/src/modules/command-result/registry.ts#voidedLowerRef': ['#voidedRef'],
  'apps/api/src/modules/command-result/registry.ts#voidedSchema': ['#voidedRollbackStatus'],
  'apps/api/src/modules/command-result/routes.ts#authorizeActivationRetryResult': [
    'apps/api/src/modules/employment/context.ts#requireEmploymentWrite',
    'apps/api/src/modules/employment/context.ts#updateContextInTransaction',
    'apps/api/src/modules/employment/late-termination-disclosure.ts#LATE_AFTER_TERMINATION_REASON',
    'apps/api/src/modules/employment/late-termination-disclosure.ts#assertRetryReceiptVisible',
    'apps/api/src/modules/employment/late-termination-disclosure.ts#retryNotPending',
    'apps/api/src/modules/employment/replay-guard.ts#requireBusinessWriteScope',
  ],
  'apps/api/src/modules/command-result/routes.ts#route:GET /api/tenant/commands/:commandId/result': [
    '#ACTIVATION_RETRY_COMMAND',
    '#COMMAND_ID',
    '#authorizeActivationRetryResult',
    'apps/api/src/modules/command-result/service.ts#readOwnCommandResult',
    'apps/api/src/modules/offer/command-result.ts#offerEditResultVisible',
    'apps/api/src/tenant-context.ts#tenantOf',
  ],
  'apps/api/src/modules/command-result/service.ts#commandResultRegistry': [
    'apps/api/src/modules/command-result/registry.ts#createCommandResultRegistry',
    'apps/api/src/modules/employment/import-command-result.ts#IMPORT_COMMAND_RESULTS',
    'apps/api/src/modules/esign/source-command-result.ts#ESIGN_COMMAND_RESULTS',
    'apps/api/src/modules/onboarding/integration-commands-result.ts#INTEGRATION_COMMAND_RESULTS',
    'apps/api/src/modules/onboarding/integration-pool-result.ts#INTEGRATION_POOL_COMMAND_RESULTS',
    'apps/api/src/modules/onboarding/integration-schemes-result.ts#INTEGRATION_SCHEME_COMMAND_RESULTS',
    'apps/api/src/modules/onboarding/integration-task-result.ts#INTEGRATION_FORM_RESULT',
    'apps/api/src/modules/onboarding/material-work-result.ts#MATERIAL_WORK_COMMAND_RESULTS',
    'apps/api/src/modules/onboarding/preparation-work-result.ts#PREPARATION_COMMAND_RESULTS',
    'apps/api/src/modules/onboarding/welcome-result.ts#WELCOME_COMMAND_RESULTS',
  ],
  'apps/api/src/modules/command-result/service.ts#latestFailureGroup': [
    'apps/api/src/modules/auth/session-resolver.ts#recheckTenant',
  ],
  'apps/api/src/modules/command-result/service.ts#readOwnCommandResult': [
    'apps/api/src/advisory-lock.ts#tryAdvisoryLock',
    'apps/api/src/command-rejection.ts#rejectionInFlight',
    'apps/api/src/command-type.ts#commandTypeOf',
    'apps/api/src/modules/auth/session-resolver.ts#recheckTenant',
    '#commandResultRegistry',
    '#latestFailureGroup',
    '#ledgerStatus',
    '#readRegisteredCommandResult',
    '#summaryOf',
    '#voidedVisible',
    'apps/api/src/modules/offer/command-result.ts#OFFER_EDIT_COMMAND',
  ],
  'apps/api/src/modules/command-result/service.ts#summaryOf': ['#ENTRY_SYNCS', '#UUID'],
  'apps/api/src/modules/command-result/service.ts#voidedChecks': [
    'apps/api/src/modules/command-result/registry.ts#voidedSchema',
  ],
  'apps/api/src/modules/command-result/service.ts#voidedVisible': ['#voidedChecks'],
};
