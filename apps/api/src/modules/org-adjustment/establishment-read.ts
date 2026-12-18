/** 编制明细的读侧投影（R2-T08 §5.4）：列随 `establishmentItems.<字段>` 的查看权，引用本单新增组织时给 itemRef。 */
import { ORG_ADJUSTMENT_SECTION_FIELDS } from '@italent/domain';
import type { OrgContent } from './content.js';
import { orgInScope, visibleItems, type Disclosure } from './disclosure.js';
import type { EstablishmentRow } from './establishment-items.js';

const PREFIX = 'establishmentItems.';
const CODES = ORG_ADJUSTMENT_SECTION_FIELDS.establishmentItems;
type Fields = ReadonlySet<string> | undefined;
const canSee = (fields: Fields, code: string) => fields === undefined || fields.has(code);

const valueOf = (row: EstablishmentRow, key: string) =>
  key === 'orgId' && row.orgItemId ? { itemRef: row.orgItemId } : row[key as keyof EstablishmentRow];

export function projectEstablishment(row: EstablishmentRow, fields: Fields) {
  return {
    id: row.id,
    seq: row.seq,
    ...Object.fromEntries(
      CODES.filter((code) => canSee(fields, code)).map((code) => {
        const key = code.slice(PREFIX.length);
        return [key, valueOf(row, key)];
      }),
    ),
    ...(canSee(fields, `${PREFIX}delta`) ? { baseVersionId: row.baseVersionId } : {}),
  };
}

export const establishmentSectionShown = (fields: Fields) => CODES.some((code) => canSee(fields, code));

/** 行可见：涉及的组织都在查看人的组织范围，引用本单新增组织时该组织行也可见（与职位明细同口径，§4.5）。 */
export function visibleEstablishments(
  source: Pick<OrgContent, 'establishments' | 'establishmentOrgs' | 'items'>,
  disclosure: Pick<Disclosure, 'orgScope' | 'orgCreators'>,
) {
  const visibleOrg = new Set(visibleItems(disclosure, source.items).items.map((row) => row.id));
  return (source.establishments ?? []).filter(
    (row) =>
      (source.establishmentOrgs?.[row.id] ?? []).every((orgId) => orgInScope(disclosure, orgId)) &&
      (!row.orgItemId || visibleOrg.has(row.orgItemId)),
  );
}

/** 业务快照的编制分区：每个可填字段按行给值（与职位分区同形，不含“变更前”列）。 */
export function establishmentSnapshot(rows: readonly EstablishmentRow[]) {
  const values: Record<string, { itemId: string; value: unknown }[]> = {};
  for (const row of rows) {
    for (const code of CODES) {
      const value = valueOf(row, code.slice(PREFIX.length));
      if (value == null) continue;
      (values[code] ??= []).push({ itemId: row.id, value });
    }
  }
  return { values, originals: {} as typeof values };
}
