import { sql, type Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { rowsOf } from '../employment/read-model.js';
import {
  authorizeInTransaction,
  getModuleViewableFieldsInTransaction,
  resolveModuleScopeInTransaction,
} from '../permission/module-access.js';
import type { DictionaryItem, PositionSourceAccess, StructurePerson } from './hr-structure.js';

const SOURCE_OBJECT = MODULE_OBJECTS.employmentRecord.code;

/** F-605 §6.1：任职查看、字段权限和具名 list 范围分别决定新增列的披露。 */
export async function positionSourceAccess(
  tx: Tx,
  deps: TenantRouteDeps,
  ctx: TenantContext,
): Promise<PositionSourceAccess | null> {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  if (!(await authorize({ ...ctx, action: 'object.view', resource: SOURCE_OBJECT }))) return null;
  const fields = await getModuleViewableFieldsInTransaction(deps, ctx, SOURCE_OBJECT, tx);
  const category = fields === undefined || fields.has('employmentType');
  const source = fields === undefined || fields.has('employmentSource');
  if (!category && !source) return null;
  const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, SOURCE_OBJECT, `${SOURCE_OBJECT}.list`);
  return { category, source, scope };
}

/** F-605 §6.2：字典候选只对有权看类别的报表样本开放。历史名称只查本次有权引用。 */
export async function positionCategories(
  tx: Tx,
  tenantId: string,
  asOf: string,
  people: readonly StructurePerson[],
): Promise<DictionaryItem[]> {
  const samples = people.flatMap((person) => {
    const id = person.positionEmployment?.categoryId;
    return id === undefined ? [] : [id];
  });
  if (samples.length === 0) return [];
  const references = [...new Set(samples.filter((id) => id !== null))];
  return rowsOf<DictionaryItem>(
    await tx.execute(sql`SELECT id, name, active FROM (
      SELECT id, name, display_order,
        deleted_at IS NULL AND enabled AND ${asOf}::date BETWEEN effective_date AND expiry_date AS active
      FROM employment_types WHERE tenant_id=${tenantId}
    ) categories
    WHERE active OR id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(references)}::jsonb))
    ORDER BY active DESC, display_order, id`),
  );
}
