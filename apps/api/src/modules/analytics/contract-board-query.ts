import { SEGMENT_NONE } from '@italent/domain';
import type { Context } from 'hono';
import { boardUuid, readBoardQuery, type BoardOutlet, type BoardQuerySpec } from './board-query.js';

export const CONTRACT_TERM_TYPES = ['fixed', 'indefinite', 'task'] as const;
const term = (value: string) => (CONTRACT_TERM_TYPES.some((key) => key === value) ? value : undefined);

const fields = {
  companyId: { value: boardUuid },
  typeId: { value: boardUuid },
  termType: { value: term },
};

const sources = {
  signByCompany: { group: boardUuid },
  signByType: { group: boardUuid },
  signByTermType: { group: (value: string) => (value === SEGMENT_NONE ? value : term(value)) },
};

export type ContractField = keyof typeof fields;
export type ContractSource = keyof typeof sources;

const spec: BoardQuerySpec<ContractField, ContractSource> = {
  dates: ['asOf', 'changeFrom', 'changeTo'],
  drill: ['group'],
  fields,
  sources,
};

export const contractBoardQuery = (c: Context, outlet: BoardOutlet) => readBoardQuery(c, spec, outlet);
