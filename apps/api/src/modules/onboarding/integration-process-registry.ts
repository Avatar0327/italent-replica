import { sql, type Tx } from '@italent/db';
import { APPROVAL_TYPES, type ApprovalTypeCode } from '@italent/domain';
import type { TenantRouteDeps } from '../../routes.js';
import {
  regularizationClosePorts,
  regularizationLaunchPorts,
  regularizationReadPorts,
} from '../employment/integration-regularization-adapter.js';
import { rowsOf } from '../employment/read-model.js';
import type { IntegrationProcessAdapter, IntegrationProcessRegistrations } from './integration-process-adapter.js';

type RegistryDeps = Pick<TenantRouteDeps, 'authorize' | 'clock'>;

/**
 * F-617c：生产登记表。首个类型只开放转正申请（DEC-1096）；其余已登记的审批类型仍保持关闭。
 * 适配器按调用方的授权器构造，所以每次装配新取，不跨请求缓存授权器。
 * 按用途拆成三份，路由只取自己真正会执行的端口，F-039 的授权声明才能与实际检查一一对应：
 * read = 定位与可恢复判断；launch = 办理与回执（含 read）；close = HR 终止 / 离职收口（含 read）。
 */
type RegistrationPorts = (deps: RegistryDeps) => Partial<IntegrationProcessAdapter>;
const registered = (ports: RegistrationPorts) => (deps: RegistryDeps) =>
  ({ regularization: { enabled: true, adapter: ports(deps) } }) satisfies IntegrationProcessRegistrations;

export const readProcessRegistrations = registered(() => regularizationReadPorts());
export const launchProcessRegistrations = registered((deps) => ({
  ...regularizationReadPorts(),
  ...regularizationLaunchPorts(deps),
}));
export const closeProcessRegistrations = registered((deps) => ({
  ...regularizationReadPorts(),
  ...regularizationClosePorts(deps),
}));

/** 同租户该审批类型当前是否有已启用且已发布的流程版本（F-617 §1：配置、候选、挂接与计划初始化共用）。 */
export async function hasPublishedProcess(tx: Tx, tenantId: string, type: ApprovalTypeCode) {
  const [published] = rowsOf(
    await tx.execute(sql`
    SELECT 1 FROM approval_processes p
    JOIN approval_process_versions v ON v.tenant_id = p.tenant_id AND v.id = p.current_version_id
      AND v.process_id = p.id
    WHERE p.tenant_id = ${tenantId} AND p.approval_type = ${type} AND p.status = 'active'
      AND p.object_code = ${APPROVAL_TYPES[type].objectCode} AND v.status = 'published'
    ORDER BY p.id LIMIT 1`),
  );
  return !!published;
}
