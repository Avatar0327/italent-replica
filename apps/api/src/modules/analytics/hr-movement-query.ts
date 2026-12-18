import type { Tx } from '@italent/db';
import { MOVEMENT_RETIREMENT_TYPE, SEGMENT_NONE, TENURE_SEGMENTS } from '@italent/domain';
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
import type { OrgTree } from './hr-structure.js';
import { readOrganizationCandidates } from './organization-candidates.js';

type DepartmentCondition = BoardCondition<'departmentId'>;

function exitCode(part: unknown): boolean {
  return part === null || (typeof part === 'string' && part.length > 0 && part.length <= 100 && !/\p{Cc}/u.test(part));
}

/** F-608 §4.1：内圈为类型，外圈追加编码或 null，返回与离职分布回执一致的元组编码。 */
function exitTuple(value: string): string | undefined {
  let parts: unknown;
  try {
    parts = JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
  if (!Array.isArray(parts)) return undefined;
  if (parts[0] === MOVEMENT_RETIREMENT_TYPE.code) {
    return parts.length === 1 || (parts.length === 2 && parts[1] === null) ? JSON.stringify(parts) : undefined;
  }
  if (parts[0] === 'leave' && (parts.length === 2 || parts.length === 3) && parts.slice(1).every(exitCode)) {
    return JSON.stringify(parts);
  }
}

const tenureKeys = new Set([...TENURE_SEGMENTS.map(({ key }) => key), SEGMENT_NONE]);
const sources = {
  '6.29': { group: exitTuple },
  '6.30': { group: exitTuple },
  '6.31': { group: (value: string) => (tenureKeys.has(value) ? value : undefined) },
};

export type MovementSource = keyof typeof sources;

const spec: BoardQuerySpec<'departmentId', MovementSource> = {
  dates: ['asOf'],
  drill: ['group'],
  fields: { departmentId: { value: boardUuid } },
  sources,
};

export const movementBoardQuery = (c: Context, outlet: BoardOutlet) => readBoardQuery(c, spec, outlet);

/** DEC-1161：只接受当前 HrMovement 范围内的有效组织。 */
export async function requireMovementDepartment(
  tx: Tx,
  tenantId: string,
  asOf: string,
  condition: DepartmentCondition | undefined,
  scope: ModuleScope,
) {
  if (!condition || !('values' in condition)) return;
  const candidates = await readOrganizationCandidates(tx, tenantId, asOf, scope);
  const ids = new Set(candidates.map(({ id }) => id));
  if (condition.values.some((id) => !ids.has(id))) unavailableBoardSelection();
}

type DepartmentRow = { departmentId: string | null };

/** F-608 §3.2：同一 asOf 行政树、固定含下级；实际部门为空时不能由组织树补根。 */
export function movementDepartmentPredicate(tree: OrgTree, condition: DepartmentCondition) {
  if (!('values' in condition)) {
    return ({ departmentId }: DepartmentRow) => (departmentId === null) === (condition.op === 'is_empty');
  }
  const selected = new Set(condition.values);
  const accepted = new Map<string, boolean>();
  return ({ departmentId }: DepartmentRow) => {
    if (departmentId === null) return false;
    const cached = accepted.get(departmentId);
    if (cached !== undefined) return cached;
    const matches = tree.chain(departmentId).some((id) => selected.has(id));
    const result = condition.op === 'eq' ? matches : !matches;
    accepted.set(departmentId, result);
    return result;
  };
}
