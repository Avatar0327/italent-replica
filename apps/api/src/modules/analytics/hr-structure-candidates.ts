import type { Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { listEmploymentForms } from '../employment/employment-forms.js';
import { listEmploymentTypes } from '../employment/employment-types.js';
import { listJobObjects } from '../job/read-model.js';
import {
  authorizeInTransaction,
  getModuleViewableFieldsInTransaction,
  resolveModuleScopeInTransaction,
  type ModuleScope,
} from '../permission/module-access.js';
import { hasCreatorScope } from '../permission/module-route-access.js';
import { unavailableBoardSelection, type BoardCondition } from './board-query.js';
import type { StructureField } from './hr-structure-query.js';
import { readOrganizationCandidates } from './organization-candidates.js';

type Condition = BoardCondition<StructureField>;
type Deps = Pick<TenantRouteDeps, 'authorize' | 'clock'>;

const selected = (condition: Condition) => ('values' in condition ? condition.values : []);
const isOrganization = ({ field }: Condition) => field === 'institutionId' || field === 'departmentId';

function requireCandidates(values: readonly string[], candidates: readonly string[]) {
  const available = new Set(candidates);
  if (values.some((id) => !available.has(id))) unavailableBoardSelection();
}

async function requireSequenceCandidates(tx: Tx, deps: Deps, ctx: TenantContext, asOf: string, condition: Condition) {
  const objectCode = MODULE_OBJECTS.jobSequence.code;
  if (!(await deps.authorize({ ...ctx, action: 'object.view', resource: objectCode, fields: [] }))) {
    unavailableBoardSelection();
  }
  const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, objectCode, `${objectCode}.list`);
  if (!scope.all && !hasCreatorScope(scope)) unavailableBoardSelection();
  const fields = await getModuleViewableFieldsInTransaction(deps, ctx, objectCode, tx);
  if (fields && (!fields.has('id') || !fields.has('name'))) unavailableBoardSelection();
  const ids = selected(condition);
  if (!ids.length) return;
  // 与职位序列列表共用当前 scope、时点版本和缺省启用过滤，指定值只缩小同一可见集合。
  const items = await listJobObjects(tx, ctx.tenantId, 'sequences', {
    ids,
    asOf,
    scope,
    enabled: true,
    offset: 0,
    limit: ids.length,
  });
  requireCandidates(
    ids,
    items.map(({ id }) => id),
  );
}

/** F-608 §5.1：旧标量与新条件走同一批量复核。 */
export async function requireStructureCandidates(
  tx: Tx,
  deps: Deps,
  ctx: TenantContext,
  asOf: string,
  conditions: readonly Condition[],
  scope: ModuleScope,
) {
  const inTenant = { ...deps, authorize: authorizeInTransaction(deps.authorize, tx) };
  const organizations = conditions.filter(isOrganization).flatMap(selected);
  if (organizations.length) {
    const items = await readOrganizationCandidates(tx, ctx.tenantId, asOf, scope);
    requireCandidates(
      organizations,
      items.map(({ id }) => id),
    );
  }

  const sequence = conditions.find(({ field }) => field === 'sequenceId');
  if (sequence) await requireSequenceCandidates(tx, inTenant, ctx, asOf, sequence);

  const form = conditions.find(({ field }) => field === 'employmentForm');
  const category = conditions.find(({ field }) => field === 'employmentType');
  if (!form && !category) return;
  // 两个任职下拉均为固定投影，复用其对象查看权、列表过滤与提交键。
  if (!(await inTenant.authorize({ ...ctx, action: 'object.view', resource: MODULE_OBJECTS.employmentRecord.code }))) {
    unavailableBoardSelection();
  }
  if (form && selected(form).length) {
    const items = await listEmploymentForms(tx, ctx.tenantId);
    requireCandidates(
      selected(form),
      items.map(({ code }) => code),
    );
  }
  if (category && selected(category).length) {
    const items = await listEmploymentTypes(tx, ctx.tenantId, 'enabled');
    requireCandidates(
      selected(category),
      items.map(({ name }) => name),
    );
  }
}
