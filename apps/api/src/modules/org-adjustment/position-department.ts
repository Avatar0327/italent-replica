/** DEC-1576、1579、1591：归属只在首次写和整单业务检查时判，不能放入重放也走的授权。 */
import type { Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { positionMismatch } from './envelope.js';
import type { PartTimeItem } from './part-time-items.js';
import { isNewPosition, jobOrgsAt, samePositionDepartment, type PositionRow } from './position-items.js';
import type { TransferItem } from './transfer-items-store.js';

type Section = 'transfer' | 'partTime';

export async function positionDepartmentIssues<S extends Section>(
  tx: Tx,
  tenantId: string,
  date: string,
  section: S,
  rows: readonly (TransferItem | PartTimeItem)[],
  positions: readonly PositionRow[] = [],
) {
  const selected = section === 'transfer' ? rows.filter((row) => !row.generatedByItemId) : rows;
  const ids = [...new Set(selected.flatMap((row) => row.positionId ?? []))];
  // 先取生效日最新版再剔除已到期版本，不因停用剔除仍属于目标部门的原职位。
  const current = ids.length ? await jobOrgsAt(tx, tenantId, ids, date) : null;
  const items = new Map(positions.map((item) => [item.id, item]));
  return selected.flatMap((row) => {
    if (row.positionId) {
      if (row.departmentId && current?.get(row.positionId)?.orgId === row.departmentId) return [];
    } else if (section === 'partTime' && row.positionItemId) {
      // 调动行引用本单职位仍由 positionReference 校验职务和组织，保留原有回执。
      const item = items.get(row.positionItemId);
      if (!item || !isNewPosition(item) || samePositionDepartment(item, row)) return [];
    } else return [];
    const mismatch = positionMismatch(section, row.positionId ? 'positionId' : 'positionItemId');
    return [{ section, itemId: row.id, seq: row.seq, ...mismatch }];
  });
}

export async function positionDepartmentError(
  tx: Tx,
  date: string,
  section: Section,
  row: TransferItem | PartTimeItem,
  positions?: readonly PositionRow[],
) {
  const [problem] = await positionDepartmentIssues(tx, row.tenantId, date, section, [row], positions);
  if (!problem) return;
  const { reason, message, field, fields } = problem;
  return new AppError('VALIDATION_FAILED', message, { reason, field, fields });
}
