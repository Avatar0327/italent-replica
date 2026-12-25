/**
 * 直接依赖图：区域 api-root（节点 → 直接依赖，字典序；同文件的依赖写作 #名字；没有依赖的叶子不登记）。
 * 生成文件（F-072）：改源码后用 `ROUTE_POLICY_UPDATE_DIGESTS=1` 重算，不要手改；冲突时取任一侧后重算。
 */
import type { Graph } from '../../../evidence-graph.js';

export const GRAPH: Graph = {
  'apps/api/src/advisory-lock.ts#advisoryLock': ['#lockKey'],
  'apps/api/src/advisory-lock.ts#advisoryLock32': ['#lockKey32'],
  'apps/api/src/advisory-lock.ts#lockKey': ['#joined'],
  'apps/api/src/advisory-lock.ts#lockKey32': ['#joined'],
  'apps/api/src/advisory-lock.ts#tryAdvisoryLock': ['#lockKey'],
  'apps/api/src/command-rejection.ts#rejectionInFlight': ['#STALE_SECONDS'],
  'apps/api/src/command-type.ts#commandTypeOf': ['#UUID_SEGMENT'],
  'apps/api/src/runtime-log.ts#logJobStepFailure': ['#safeCode'],
  'apps/api/src/system-actor.ts#auditActor': ['#SYSTEM_USER_ID'],
  'apps/api/src/tenant-init-gate.ts#assertTenantInitGate': ['#tenantInitGateKey'],
  'apps/api/src/tenant-init-gate.ts#lockTenantInitGateShared': ['#tenantInitGateKey'],
  'apps/api/src/tenant-init-gate.ts#tenantInitGateKey': [
    'apps/api/src/advisory-lock.ts#asUuid',
    'apps/api/src/advisory-lock.ts#lockKey',
  ],
};
