import type { Tx } from '@italent/db';
import { APPROVAL_CATEGORIES } from '@italent/domain';
import type { Context } from 'hono';
import type { ModuleScope } from '../permission/module-access.js';
import {
  boardUuid,
  readBoardQuery,
  unavailableBoardSelection,
  type BoardCondition,
  type BoardOutlet,
  type BoardQuerySpec,
} from './board-query.js';
import { readOrganizationCandidates } from './organization-candidates.js';

const categories: ReadonlySet<string> = new Set(APPROVAL_CATEGORIES);
const fields = {
  category: { value: (value: string) => (categories.has(value) ? value : undefined) },
  departmentId: { value: boardUuid },
};

export type ProcessField = keyof typeof fields;

const spec: BoardQuerySpec<ProcessField, never> = {
  dates: ['asOf', 'from', 'to'],
  drill: ['group', 'series', 'hit'],
  fields,
  sources: {},
};

export function processBoardQuery(c: Context, outlet: BoardOutlet) {
  return readBoardQuery(c, spec, outlet);
}

export async function requireProcessCandidates(
  tx: Tx,
  tenantId: string,
  asOf: string,
  conditions: readonly BoardCondition<ProcessField>[],
  scope: ModuleScope,
) {
  const department = conditions.find(({ field }) => field === 'departmentId');
  if (department === undefined || !('values' in department)) return;
  // F-608 §5.1：B51 查看权已在入口确认。候选按 F-541 行政树复核，统计范围仍由行集谓词裁剪。
  const candidates = await readOrganizationCandidates(tx, tenantId, asOf, scope);
  const ids = new Set(candidates.map(({ id }) => id));
  if (department.values.some((id) => !ids.has(id))) unavailableBoardSelection();
}
