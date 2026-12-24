/** R2-T08 §4.5：兼职行的投影与行可见性，详情、分区、校验信封共用。 */
import { sql, type Tx } from '@italent/db';
import { ORG_ADJUSTMENT_SECTION_FIELDS } from '@italent/domain';
import { employmentCreator } from '../employment/visibility.js';
import { rowsOf } from '../org/read-model.js';
import { scopeSql } from '../permission/module-access.js';
import type { OrgContent } from './content.js';
import { canSee, orgInScope, visibleItems, type Disclosure } from './disclosure.js';
import { partTimeSources, sourceIds, type PartTimeItem } from './part-time-items.js';

const codes = ORG_ADJUSTMENT_SECTION_FIELDS.partTimeItems;
type Viewer = Pick<Disclosure, 'orgScope' | 'orgCreators' | 'employmentScope'>;

export const partTimeSectionShown = (fields: Disclosure['fields']) => codes.some((code) => canSee(fields, code));

function entries(row: PartTimeItem, fields?: Disclosure['fields']) {
  return codes
    .filter((code) => canSee(fields, code))
    .map((code) => {
      const key = code.slice('partTimeItems.'.length);
      if (key === 'departmentId' && row.departmentItemId) return [key, { itemRef: row.departmentItemId }] as const;
      if (key === 'positionId' && row.positionItemId) return [key, { itemRef: row.positionItemId }] as const;
      return [key, row[key as keyof PartTimeItem]] as const;
    });
}

export function projectPartTime(row: PartTimeItem, fields: Disclosure['fields']) {
  return { id: row.id, seq: row.seq, ...Object.fromEntries(entries(row, fields)) };
}

export function partTimeSnapshot(rows: readonly PartTimeItem[]) {
  const values: Record<string, { itemId: string; value: unknown }[]> = {};
  for (const row of rows) {
    for (const [key, value] of entries(row)) {
      if (value !== null) (values[`partTimeItems.${key}`] ??= []).push({ itemId: row.id, value });
    }
  }
  return values;
}

export async function visiblePartTimes(
  tx: Tx,
  tenantId: string,
  viewer: Viewer,
  source: Pick<OrgContent, 'items' | 'partTimes'>,
  effectiveDate: string,
) {
  const all = source.partTimes ?? [];
  // 审批人（含冻结份）只按节点披露字段，不回查当前任职或组织。
  if (!all.length || (!viewer.orgScope && !viewer.employmentScope)) return all;
  const orgs = new Set(visibleItems(viewer, source.items).items.map((item) => item.id));
  const sources = await partTimeSources(tx, tenantId, sourceIds(all), effectiveDate);
  const scope = viewer.employmentScope;
  const person = sql`e.id`;
  const predicate = scope ? scopeSql(scope, { person, creator: employmentCreator(tenantId, person) }) : sql`true`;
  const employees = rowsOf<{ id: string }>(
    await tx.execute(sql`
      SELECT e.id FROM employment_employees e
      WHERE e.tenant_id=${tenantId} AND e.id = ANY(${`{${all.map((row) => row.employeeId).join(',')}}`}::uuid[])
        AND ${predicate}
    `),
  );
  const allowed = new Set(employees.map((row) => row.id));
  return all.filter((row) => {
    if (!allowed.has(row.employeeId)) return false;
    if (row.departmentId && !orgInScope(viewer, row.departmentId)) return false;
    if (row.departmentItemId && !orgs.has(row.departmentItemId)) return false;
    if (!row.partTimeRecordId) return true;
    const original = sources.get(row.partTimeRecordId);
    return (
      original?.employeeId === row.employeeId && !!original.departmentId && orgInScope(viewer, original.departmentId)
    );
  });
}
