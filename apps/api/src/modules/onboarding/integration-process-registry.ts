import type { TenantRouteDeps } from '../../routes.js';
import { regularizationIntegrationAdapter } from '../employment/integration-regularization-adapter.js';
import type { IntegrationProcessRegistrations } from './integration-process-adapter.js';

type RegistryDeps = Pick<TenantRouteDeps, 'authorize' | 'clock'>;

/**
 * F-617c：生产登记表。首个类型只开放转正申请（DEC-1096）；其余已登记的审批类型仍保持关闭。
 * 适配器按调用方的授权器构造，所以每次装配新取，不跨请求缓存授权器。
 */
export function productionProcessRegistrations(deps: RegistryDeps): IntegrationProcessRegistrations {
  return { regularization: { enabled: true, adapter: regularizationIntegrationAdapter(deps) } };
}
