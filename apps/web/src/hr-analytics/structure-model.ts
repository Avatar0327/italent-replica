import {
  AGE_SEGMENTS,
  EDUCATION_TIERS,
  HR_STRUCTURE_COMPONENTS,
  SEGMENT_NONE,
  TENURE_SEGMENTS,
  type BoardComponentKind,
  type HrStructureCode,
} from '@italent/domain';
import { pageQuery } from '../foundation/client.js';
import { cellText, pageSize, type Filters } from '../hr-reports/model.js';
import {
  candidateUuid,
  organizationCandidatesUrl,
  type ChartPoint,
  type GroupChartKind,
  type MemberDetail,
} from './model.js';
export { memberDetailTable as structureDetailTable } from './model.js';
import { m } from './messages.js';
import { linkageParams, validBoardValue, type BoardPoint } from './board-interaction.js';

const base = '/api/tenant/analytics/hr-structure';

export function structureOrgUrl(asOf: string) {
  return organizationCandidatesUrl('HrStructure', asOf);
}

function queryOf(filters: Filters, linkage: readonly BoardPoint[]) {
  const params = new URLSearchParams({ asOf: filters.asOf! });
  if (filters.conditions) params.set('conditions', filters.conditions);
  if (linkage.length) params.set('linkage', JSON.stringify(linkageParams(linkage)));
  return params;
}

export const structureOverviewUrl = (filters: Filters, linkage: readonly BoardPoint[] = []) =>
  `${base}?${queryOf(filters, linkage)}`;

export function structureDetailUrl(
  code: HrStructureCode,
  filters: Filters,
  page: number | undefined,
  group?: string,
  linkage: readonly BoardPoint[] = [],
) {
  const params = queryOf(filters, linkage);
  if (group !== undefined) params.set('group', group);
  if (page !== undefined) pageQuery({ page, pageSize }).forEach((value, key) => params.set(key, value));
  const suffix = page === undefined ? '/export' : '';
  return `${base}/components/${encodeURIComponent(code)}${suffix}?${params}`;
}

interface StructureGroup {
  key: string;
  label: string;
  count: number;
  total?: number;
  ratio?: number | null;
}
interface StructureComponent {
  code: HrStructureCode;
  name: string;
  kind: BoardComponentKind;
  value: number | null;
  count?: number;
  groups: StructureGroup[] | null;
}
export interface StructureOverview {
  asOf: string;
  hasDataPermission: boolean;
  components: StructureComponent[];
}
export type StructureDetail = MemberDetail & Pick<StructureComponent, 'code' | 'name' | 'kind'>;

const charts: Partial<Record<HrStructureCode, GroupChartKind>> = {
  '6.04': 'column',
  '6.05': 'bar',
  '6.06': 'column',
  '6.07': 'pie',
  '6.08': 'column',
  '6.11': 'bar',
  '6.12': 'pie',
  '6.13': 'column',
  '6.14': 'pie',
};
const uuidOrNone = (key: string) => key === SEGMENT_NONE || candidateUuid.test(key);
const segment = (values: readonly { key: string }[]) => (key: string) =>
  key === SEGMENT_NONE || values.some((value) => value.key === key);
const sourceKeys: Partial<Record<HrStructureCode, (key: string) => boolean>> = {
  '6.04': (key) => candidateUuid.test(key),
  '6.05': uuidOrNone,
  '6.06': uuidOrNone,
  '6.07': (key) => key === 'regular' || key === 'probation',
  '6.08': segment(TENURE_SEGMENTS),
  '6.11': (key) => candidateUuid.test(key),
  '6.12': segment(EDUCATION_TIERS),
  '6.13': segment(AGE_SEGMENTS),
  '6.14': validBoardValue,
};

const units: Partial<Record<HrStructureCode, string>> = { '6.02': m.age, '6.03': m.years };

export function structureCards(data: StructureOverview) {
  const byCode = new Map(data.components.map((component) => [component.code, component]));
  return HR_STRUCTURE_COMPONENTS.flatMap(({ code }) => {
    const component = byCode.get(code);
    if (!component) return [];
    const ratio = component.kind === 'ratio';
    const points: ChartPoint[] = (component.groups ?? []).map(({ key, label, count, total, ratio: rate }) => ({
      key,
      label: label || key,
      value: ratio ? (rate ?? null) : count,
      text: ratio ? `${cellText('rate', rate)} · ${count} / ${cellText('value', total)}` : cellText('value', count),
    }));
    const linkable = new Set(
      (component.groups ?? [])
        .filter(({ count, key }) => count > 0 && validBoardValue(key) && sourceKeys[code]?.(key))
        .map(({ key }) => key),
    );
    const body: GroupChartKind | 'stat' | 'map' = component.kind === 'unavailable' ? 'map' : (charts[code] ?? 'stat');
    const unit = units[code];
    const value = cellText('value', component.value);
    return [
      {
        code,
        name: component.name,
        body,
        text: unit && component.value !== null ? `${value} ${unit}` : value,
        wholeCount: component.kind === 'average' ? (component.count ?? null) : component.value,
        ratio,
        points,
        linkable,
      },
    ];
  });
}
export type StructureCard = ReturnType<typeof structureCards>[number];
