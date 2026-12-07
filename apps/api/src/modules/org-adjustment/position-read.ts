import type { Tx } from '@italent/db';
import { ORG_ADJUSTMENT_SECTION_FIELDS } from '@italent/domain';
import type { OrgContent } from './content.js';
import { canSee, orgInScope, visibleItems, type Disclosure } from './disclosure.js';
import { positionOriginal, type PositionRow } from './position-items.js';

const PREFIX = 'positionItems.';
const CODES = ORG_ADJUSTMENT_SECTION_FIELDS.positionItems;
const valueOf = (row: PositionRow, key: string) =>
  key === 'orgId' && row.orgItemId ? { itemRef: row.orgItemId } : row[key as keyof PositionRow];

export function projectPosition(row: PositionRow, fields: Disclosure['fields']) {
  return {
    id: row.id,
    seq: row.seq,
    ...Object.fromEntries(
      CODES.filter((code) => canSee(fields, code)).map((code) => {
        const key = code.slice(PREFIX.length);
        return [key, valueOf(row, key)];
      }),
    ),
    ...(canSee(fields, 'positionItems.targetPositionId') ? { baseVersionId: row.baseVersionId } : {}),
  };
}

export function positionSectionShown(disclosure: Pick<Disclosure, 'fields'>) {
  return CODES.some((code) => canSee(disclosure.fields, code));
}

export function visiblePositions(
  source: Pick<OrgContent, 'positions' | 'positionOrgs' | 'items'>,
  disclosure: Pick<Disclosure, 'orgScope' | 'orgCreators'>,
) {
  const visibleOrg = new Set(visibleItems(disclosure, source.items).items.map((row) => row.id));
  return (source.positions ?? []).filter(
    (row) =>
      (source.positionOrgs?.[row.id] ?? []).every((orgId) => orgInScope(disclosure, orgId)) &&
      (!row.orgItemId || visibleOrg.has(row.orgItemId)),
  );
}

export async function positionSnapshot(tx: Tx, rows: readonly PositionRow[]) {
  const values: Record<string, { itemId: string; value: unknown }[]> = {};
  const originals: typeof values = {};
  for (const row of rows) {
    const base = await positionOriginal(tx, row);
    for (const code of CODES) {
      const key = code.slice(PREFIX.length);
      const value = valueOf(row, key);
      if (value == null && !(key === 'parentPositionId' && row.parentSpecified)) continue;
      const original = key === 'parentPositionId' ? base?.directParentId : base?.[key as keyof typeof base];
      if (row.adjustType === 2 && value === original) continue;
      (values[code] ??= []).push({ itemId: row.id, value });
      if (base && original !== undefined) (originals[code] ??= []).push({ itemId: row.id, value: original });
    }
  }
  return { values, originals };
}
