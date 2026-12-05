import type { Evidence, Obligation } from './types.js';

const REGISTRY = 'apps/api/src/modules/onboarding/integration-process-registry.ts#productionProcessRegistrations';
const ADAPTER = 'apps/api/src/modules/employment/integration-regularization-adapter.ts';
const LINKAGE_UNIT = 'apps/api/src/modules/employment/context.ts#requireLinkedEmploymentRecord';
const LINKAGE_ANCHOR = "throw new AppError('LINKED_RECORD_OUT_OF_SCOPE'";
const RECORD = 'TenantBase.EmploymentRecord';

/**
 * F-617c：融入任务“转正申请”适配器沿转正原入口的授权链办理（DEC-1096）。路由经生产注册表取到适配器，
 * 适配器在事务内重建任职上下文：对象新增权 + 员工范围 / 任职联动复核。这两项是办理时对原业务的现权复核，
 * 不是融入对象自己的准入，因此只在这条“process”链上登记。
 */
export function processAdapterObligations(chain: Evidence[], linked = true): Obligation[] {
  const at = [
    ...chain,
    { role: 'call', unit: REGISTRY, anchor: 'regularizationIntegrationAdapter(deps)' },
  ] satisfies Evidence[];
  const create: Obligation = {
    perm: `obj:${RECORD}:create`,
    need: linked ? { scope: 'guard', guard: 'employment.linkage' } : { scope: 'none' },
    facts: ['object:object.* 动作', `objectOp:${RECORD}:create`],
    at: [
      ...at,
      {
        role: 'impl',
        unit: `${ADAPTER}#regularizationIntegrationAdapter`,
        anchor: "action: 'object.create',",
      },
      ...(linked ? [{ role: 'scope' as const, unit: LINKAGE_UNIT, anchor: LINKAGE_ANCHOR }] : []),
    ],
  };
  const linkage: Obligation = {
    perm: 'guard:employment.linkage',
    facts: ['guard:employment.linkage'],
    at: [
      ...at,
      {
        role: 'impl',
        unit: LINKAGE_UNIT,
        anchor: LINKAGE_ANCHOR,
      },
    ],
  };
  return linked ? [create, linkage] : [create];
}
