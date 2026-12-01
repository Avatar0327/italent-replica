// F-608 §4：与服务端使用相同的请求形状，标签只用于当前已授权的展示。
export type BoardOperator = 'all' | 'eq' | 'ne' | 'is_empty' | 'not_empty';
export type BoardCondition =
  | { field: string; op: 'eq' | 'ne'; values: string[]; includeChildren?: boolean }
  | { field: string; op: 'is_empty' | 'not_empty' };

export interface BoardConditionField {
  key: string;
  label: string;
  available: boolean;
  options: { value: string; label: string }[];
  includeChildren?: boolean;
  accepts?(value: string): boolean;
}

export interface BoardPoint {
  source: string;
  sourceLabel: string;
  group: string;
  series?: string;
  label: string;
}

export const MAX_FIELD_VALUES = 20;
const MAX_VALUES = 32;
const MAX_QUERY_BYTES = 6144;
const encoder = new TextEncoder();
export const valueOperator = (op: BoardOperator) => op === 'eq' || op === 'ne';

export function validBoardValue(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && encoder.encode(value).length <= 1024 && !/\p{Cc}/u.test(value)
  );
}

export function validConditions(input: unknown, fields: readonly BoardConditionField[], authorize = true) {
  if (!Array.isArray(input) || input.length > fields.length) return false;
  const seen = new Set<string>();
  let total = 0;
  for (const condition of input) {
    if (!condition || typeof condition !== 'object' || Array.isArray(condition)) return false;
    const { field, op, values, includeChildren } = condition;
    const entry = fields.find(({ key }) => key === field);
    if (!entry || (authorize && !entry.available) || seen.has(field)) return false;
    seen.add(field);
    if (op === 'is_empty' || op === 'not_empty') {
      if (Object.keys(condition).length !== 2) return false;
      continue;
    }
    if (op !== 'eq' && op !== 'ne') return false;
    if (Object.keys(condition).some((key) => !['field', 'op', 'values', 'includeChildren'].includes(key))) return false;
    if (includeChildren !== undefined && (entry.includeChildren === undefined || typeof includeChildren !== 'boolean'))
      return false;
    if (!Array.isArray(values) || !values.length || values.length > MAX_FIELD_VALUES) return false;
    total += values.length;
    if (total > MAX_VALUES) return false;
    const permitted = new Set(entry.options.map(({ value }) => value));
    if (
      !values.every(
        (value) => validBoardValue(value) && entry.accepts?.(value) !== false && (!authorize || permitted.has(value)),
      )
    )
      return false;
  }
  return true;
}

export function readConditions(raw?: string): BoardCondition[] | undefined {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as BoardCondition[]) : undefined;
  } catch {
    return undefined;
  }
}

export const pointId = ({ source, group, series }: BoardPoint) => JSON.stringify([source, group, series]);

export function linkageParams(points: readonly BoardPoint[]) {
  const bySource = new Map<string, { group: string; series?: string }[]>();
  for (const { source, group, series } of points) {
    const list = bySource.get(source) ?? [];
    list.push({ group, series });
    bySource.set(source, list);
  }
  return [...bySource].map(([source, points]) => ({ source, points }));
}

export function withBoardPoint(points: readonly BoardPoint[], point: BoardPoint) {
  const previous = points.findIndex((item) => pointId(item) === pointId(point));
  if (previous !== -1) return points.filter((_, index) => index !== previous);
  if (!validBoardValue(point.group) || (point.series !== undefined && !validBoardValue(point.series))) return;
  if (points.length >= 16 || points.filter(({ source }) => source === point.source).length >= 8) return;
  if (new Set([...points, point].map(({ source }) => source)).size > 4) return;
  return [...points, point];
}

export function boardQueryFits(url: string) {
  return encoder.encode(url.slice(url.indexOf('?') + 1)).length <= MAX_QUERY_BYTES;
}
