/** DEC-1510③ 兼职直选职位的可达性。只存判过的部门，重放不按后来生效的职位版本重新选部门。 */
import { isUuid, sql, type Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { EMPLOYMENT_OBJECT, requireScopedEmploymentObject } from '../employment/context.js';
import { rowsOf } from '../employment/record-store.js';
import type { EmploymentContext } from '../employment/types.js';
import { resolveModuleScopeInTransaction } from '../permission/module-access.js';
import { ROW_NOT_FOUND } from './hidden-rows.js';
import type { PartTimeChange } from './part-time-access.js';
import type { TransferAuthorityDeps } from './transfer-access.js';

export type PositionScopes = { positionId: string; orgId: string }[];
const missing = () => new AppError('NOT_FOUND', ROW_NOT_FOUND);

export async function checkPartTimePositions(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: EmploymentContext,
  effectiveDate: string,
  { before, after }: PartTimeChange,
  saved?: PositionScopes,
): Promise<PositionScopes> {
  const ids = [before?.positionId, after?.positionId].filter((id): id is string => !!id);
  const selected = [...new Set(ids)];
  if (saved !== undefined && (!Array.isArray(saved) || saved.length !== selected.length)) throw missing();
  if (!selected.length) return [];
  const scope = ctx.scope ?? (await resolveModuleScopeInTransaction(deps, ctx, tx, EMPLOYMENT_OBJECT));
  const employeeId = (before ?? after)!.employeeId;
  // 先取当日最新版再判有效性。原职位已到期时仍用这一版的部门，不回退到旧部门。
  const versions = saved
    ? []
    : rowsOf<{ id: string; org: string; active: boolean }>(
        await tx.execute(sql`
          SELECT DISTINCT ON (object_id) object_id AS id, org_id AS org,
            enabled AND stop_date >= ${effectiveDate}::date AS active
          FROM job_position_versions
          WHERE tenant_id=${ctx.tenantId} AND object_id=ANY(${`{${selected.join(',')}}`}::uuid[])
            AND start_date <= ${effectiveDate}::date
          ORDER BY object_id, start_date DESC, version_no DESC`),
      );
  const anchors: PositionScopes = [];
  for (const [index, positionId] of selected.entries()) {
    const version = versions.find((row) => row.id === positionId);
    const prior = saved?.[index];
    if (saved && (prior?.positionId !== positionId || typeof prior.orgId !== 'string' || !isUuid(prior.orgId)))
      throw missing();
    const orgId = prior?.orgId ?? version?.org;
    await requireScopedEmploymentObject(tx, { ...ctx, scope }, employeeId, orgId ?? null).catch((error: unknown) => {
      if (error instanceof AppError && error.code === 'NOT_FOUND') throw missing();
      throw error;
    });
    if (!orgId || (!saved && positionId !== before?.positionId && !version?.active)) throw missing();
    anchors.push({ positionId, orgId });
  }
  return anchors;
}
