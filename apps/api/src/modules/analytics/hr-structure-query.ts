import { AGE_SEGMENTS, EDUCATION_TIERS, SEGMENT_NONE, TENURE_SEGMENTS } from '@italent/domain';
import type { Context } from 'hono';
import { boardUuid, readBoardQuery, type BoardOutlet, type BoardQuerySpec } from './board-query.js';

const option = (keys: readonly string[]) => (value: string) => (keys.includes(value) ? value : undefined);
const segment = (options: readonly { key: string }[]) => option([...options.map(({ key }) => key), SEGMENT_NONE]);
const uuidOrNone = (value: string) => (value === SEGMENT_NONE ? value : boardUuid(value));

const fields = {
  institutionId: { value: boardUuid, legacyChildren: 'institutionIncludeChildren' },
  departmentId: { value: boardUuid, legacyChildren: 'departmentIncludeChildren' },
  sequenceId: { value: boardUuid },
  employmentForm: { value: (value: string) => (/^[a-z][a-z0-9_-]{0,99}$/.test(value) ? value : undefined) },
  employmentType: { value: (value: string) => (value.length <= 200 ? value : undefined) },
} as const;

const sources = {
  '6.04': { group: boardUuid },
  '6.05': { group: uuidOrNone },
  '6.06': { group: uuidOrNone },
  '6.07': { group: option(['regular', 'probation']) },
  '6.08': { group: segment(TENURE_SEGMENTS) },
  '6.11': { group: boardUuid },
  '6.12': { group: segment(EDUCATION_TIERS) },
  '6.13': { group: segment(AGE_SEGMENTS) },
  '6.14': {},
} as const;

export type StructureField = keyof typeof fields;
export type StructureSource = keyof typeof sources;

const spec: BoardQuerySpec<StructureField, StructureSource> = {
  dates: ['asOf'],
  drill: ['group'],
  fields,
  sources,
};

export const structureBoardQuery = (c: Context, outlet: BoardOutlet) => readBoardQuery(c, spec, outlet);
