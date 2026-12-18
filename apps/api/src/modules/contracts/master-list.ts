import type { ModuleScope } from '../permission/module-access.js';

/** 合同主数据列表没有按组织或创建人放行的分支（F-608 §5.1）。 */
export function hasContractMasterListScope(scope: ModuleScope | undefined) {
  return scope?.all === true;
}
