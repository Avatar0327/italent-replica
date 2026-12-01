import { isUuid } from '@italent/db';
import type { Context } from 'hono';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import { validateComponentExportQuery } from './component-export.js';

const MAX_QUERY_BYTES = 6144;
const MAX_VALUES = 32;
const MAX_POINTS = 16;

type Normalize = (value: string) => string | undefined;
interface FieldSpec {
  readonly value?: Normalize;
  readonly legacyChildren?: string;
}
interface SourceSpec {
  readonly group?: Normalize;
  readonly series?: Normalize;
}

export interface BoardQuerySpec<Field extends string, Source extends string> {
  readonly dates: readonly string[];
  readonly drill: readonly string[];
  readonly fields: Readonly<Record<Field, FieldSpec>>;
  readonly sources: Readonly<Record<Source, SourceSpec>>;
}

export type BoardCondition<Field extends string> =
  | { field: Field; op: 'eq' | 'ne'; values: readonly string[]; includeChildren?: boolean }
  | { field: Field; op: 'is_empty' | 'not_empty' };

export interface BoardLinkage<Source extends string> {
  readonly source: Source;
  readonly points: readonly { group: string; series?: string }[];
}
export interface BoardQuery<Field extends string, Source extends string> {
  readonly conditions: readonly BoardCondition<Field>[];
  readonly linkage: readonly BoardLinkage<Source>[];
}
export type BoardOutlet = 'overview' | 'detail' | 'export';

export const boardUuid: Normalize = (value) => (isUuid(value) ? value.toLowerCase() : undefined);

export function unavailableBoardSelection(): never {
  throw new AppError('FORBIDDEN', '部分筛选条件不可用');
}

function invalidQuery(): never {
  throw new AppError('VALIDATION_FAILED', '看板筛选条件不合法');
}

const value = z
  .string()
  .min(1)
  .refine((text) => Buffer.byteLength(text) <= 1024 && !/\p{Cc}/u.test(text));
const condition = z.union([
  z.strictObject({
    field: z.string(),
    op: z.enum(['eq', 'ne']),
    values: z.array(value).min(1).max(20),
    includeChildren: z.boolean().optional(),
  }),
  z.strictObject({ field: z.string(), op: z.enum(['is_empty', 'not_empty', 'all']) }),
]);
const links = z
  .array(
    z.strictObject({
      source: z.string(),
      points: z
        .array(z.strictObject({ group: value, series: value.optional() }))
        .min(1)
        .max(8),
    }),
  )
  .max(4);

function jsonArray(raw: string | null): unknown {
  if (raw === null) return [];
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return invalidQuery();
  }
}

function normalize(raw: string, parser?: Normalize) {
  if (!parser) return raw;
  return parser(raw) ?? invalidQuery();
}

function readLegacyFields(params: URLSearchParams, fields: Readonly<Record<string, FieldSpec>>) {
  return Object.entries(fields).flatMap(([field, { legacyChildren }]) => {
    const raw = params.get(field);
    const flag = legacyChildren ? params.get(legacyChildren) : null;
    if (flag !== null && (raw === null || (flag !== 'true' && flag !== 'false'))) invalidQuery();
    return raw === null
      ? []
      : [{ field, op: 'eq', values: [raw], ...(flag === null ? {} : { includeChildren: flag === 'true' }) }];
  });
}

function parseConditions<Field extends string>(raw: unknown, fields: Readonly<Record<Field, FieldSpec>>) {
  const parsed = z.array(condition).max(Object.keys(fields).length).safeParse(raw);
  if (!parsed.success) return invalidQuery();
  const seen = new Set<string>();
  const conditions: BoardCondition<Field>[] = [];
  let total = 0;
  for (const item of parsed.data) {
    if (!Object.hasOwn(fields, item.field) || seen.has(item.field)) invalidQuery();
    seen.add(item.field);
    const field = item.field as Field;
    if (item.op === 'all') continue;
    if ('values' in item) {
      const { values, includeChildren, op } = item;
      total += values.length;
      const spec = fields[field];
      if (total > MAX_VALUES || (includeChildren !== undefined && !spec.legacyChildren)) invalidQuery();
      conditions.push({
        field,
        op,
        values: [...new Set(values.map((v) => normalize(v, spec.value)))],
        includeChildren,
      });
    } else {
      conditions.push({ field, op: item.op });
    }
  }
  return conditions;
}

function parseLinkage<Source extends string>(raw: unknown, sources: Readonly<Record<Source, SourceSpec>>) {
  const parsed = links.safeParse(raw);
  if (!parsed.success) return invalidQuery();
  const seen = new Set<string>();
  let total = 0;
  return parsed.data.map(({ source: key, points }): BoardLinkage<Source> => {
    total += points.length;
    if (total > MAX_POINTS || !Object.hasOwn(sources, key) || seen.has(key)) invalidQuery();
    seen.add(key);
    const source = key as Source;
    const spec = sources[source];
    const distinct = new Map<string, BoardLinkage<Source>['points'][number]>();
    for (const point of points) {
      if ((point.series !== undefined) !== (spec.series !== undefined)) invalidQuery();
      const group = normalize(point.group, spec.group);
      const series = point.series === undefined ? undefined : normalize(point.series, spec.series);
      distinct.set(JSON.stringify([group, series]), series === undefined ? { group } : { group, series });
    }
    return { source, points: [...distinct.values()] };
  });
}

/** F-608 §4：先按编码后的查询长度和出口白名单校验，再让新旧输入共用条件解析。 */
export function readBoardQuery<Field extends string, Source extends string>(
  c: Context,
  spec: BoardQuerySpec<Field, Source>,
  outlet: BoardOutlet,
): BoardQuery<Field, Source> {
  const url = c.req.url;
  const start = url.indexOf('?');
  if (start !== -1 && Buffer.byteLength(url.slice(start + 1)) > MAX_QUERY_BYTES) {
    throw new AppError('PAYLOAD_TOO_LARGE', '看板查询超过长度上限');
  }
  const fields: Readonly<Record<string, FieldSpec>> = spec.fields;
  const legacy = Object.entries(fields).flatMap(([key, entry]) =>
    entry.legacyChildren ? [key, entry.legacyChildren] : [key],
  );
  const params = validateComponentExportQuery(
    c,
    [
      ...spec.dates,
      'conditions',
      'linkage',
      ...legacy,
      ...(outlet === 'overview' ? [] : spec.drill),
      ...(outlet === 'detail' ? ['page', 'pageSize'] : []),
    ],
    '看板查询包含不支持或重复的参数',
  );
  const conditions = params.get('conditions');
  const linkage = params.get('linkage');
  const usesLegacy = legacy.some((key) => params.has(key));
  if (usesLegacy && (conditions !== null || linkage !== null)) invalidQuery();
  return {
    conditions: parseConditions(usesLegacy ? readLegacyFields(params, fields) : jsonArray(conditions), spec.fields),
    linkage: parseLinkage(jsonArray(linkage), spec.sources),
  };
}
