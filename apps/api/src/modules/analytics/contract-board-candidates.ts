import { contractCompanies, contractTypes, sql, type Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { inArray } from 'drizzle-orm';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { hasContractMasterListScope } from '../contracts/master-list.js';
import {
  authorizeInTransaction,
  getModuleViewableFieldsInTransaction,
  resolveModuleScopeInTransaction,
} from '../permission/module-access.js';
import { unavailableBoardSelection, type BoardCondition } from './board-query.js';
import type { ContractField } from './contract-board-query.js';

const masters = {
  companyId: { objectCode: MODULE_OBJECTS.contractCompany.code, table: contractCompanies },
  typeId: { objectCode: MODULE_OBJECTS.contractType.code, table: contractTypes },
};

/** F-608 §5.1：独立复核公司／合同类型列表的授权；期限类型沿用看板枚举。 */
export async function requireContractCandidates(
  tx: Tx,
  deps: Pick<TenantRouteDeps, 'authorize' | 'clock'>,
  ctx: TenantContext,
  conditions: readonly BoardCondition<ContractField>[],
) {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  for (const condition of conditions) {
    if (condition.field === 'termType') continue;
    const { objectCode, table } = masters[condition.field];
    if (!(await authorize({ ...ctx, action: 'object.view', resource: objectCode }))) unavailableBoardSelection();
    const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, objectCode, `${objectCode}.list`);
    if (!hasContractMasterListScope(scope)) unavailableBoardSelection();
    const fields = await getModuleViewableFieldsInTransaction(deps, ctx, objectCode, tx);
    if (fields && (!fields.has('id') || !fields.has('name'))) unavailableBoardSelection();
    if (!('values' in condition)) continue;
    // 主数据列表包括停用项；同一授权集合只按这次提交的规范 ID 缩小，并核对全部值。
    const items = await tx
      .select({ id: table.id })
      .from(table)
      .where(sql`${table.tenantId}=${ctx.tenantId} AND ${inArray(table.id, [...condition.values])}`);
    if (items.length !== condition.values.length) unavailableBoardSelection();
  }
}
