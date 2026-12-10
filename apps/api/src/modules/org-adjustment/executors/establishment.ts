/**
 * R2-T08 §5.4 / §5.8 编制明细执行器（新建 1 / 调整 2）：申请人组织范围复核 → 基线 → 写编制版本（延后校验，登记进
 * 本组收集器，由 `withEstablishmentGroup` 在提交前按末级状态统一校验）。重跑时 `exec_phase = 2` 的行直接跳过。
 */
import { and, eq, orgAdjustmentEstablishmentItems as table, sql, type Tx } from '@italent/db';
import { AppError } from '../../../errors.js';
import { rowsOf } from '../../approval/context.js';
import { createCapacity, updateCapacity } from '../../establishment/capacity-service.js';
import { lockEstablishment } from '../../establishment/store.js';
import { currentCapacity, establishmentOrganizations, movedCapacity } from '../establishment-items.js';
import { assertNoLaterEstablishmentVersions } from '../later-versions.js';
import type { GroupExecutor, GroupInput } from '../execution-groups.js';
import { applicantScopes, type ApplicantScopeOf } from './applicant-scope.js';
import { establishmentContext } from './establishment-end.js';
import { createdOrgId } from './position.js';

const DEFAULT_SCHEME_CODE = 'DEFAULT';
type Row = typeof table.$inferSelect;

/** 先取每个方案在生效日的现行版本，再判编码、启用与失效日（被改码、停用、失效的 DEFAULT 都不可用）。 */
async function defaultSchemeId(tx: Tx, tenantId: string, date: string) {
  const [scheme] = rowsOf<{ id: string }>(
    await tx.execute(sql`SELECT id FROM (
        SELECT DISTINCT ON (scheme_id) scheme_id AS id, code, enabled, stop_date FROM establishment_scheme_versions
        WHERE tenant_id=${tenantId} AND start_date<=${date}::date ORDER BY scheme_id, start_date DESC, version_no DESC
      ) current WHERE code=${DEFAULT_SCHEME_CODE} AND enabled AND stop_date>=${date}::date LIMIT 1`),
  );
  if (!scheme) throw new AppError('CONFLICT', '默认编制方案不可用', { reason: 'ESTABLISHMENT_SCHEME_UNAVAILABLE' });
  return scheme.id;
}

async function createRow(tx: Tx, input: GroupInput, row: Row, scope: ReturnType<typeof applicantScopes>) {
  const { effectiveDate } = input.adjustment;
  const orgId = await createdOrgId(tx, input, row.orgItemId!);
  await scope.createdOrg(orgId, row.orgItemId!);
  const schemeId = await defaultSchemeId(tx, input.tenantId, effectiveDate);
  await createCapacity(
    tx,
    establishmentContext(input),
    { orgId, schemeId, periodStart: `${effectiveDate.slice(0, 4)}-01-01`, effectiveDate, localCapacity: row.delta },
    { deferConstraints: true },
  );
}

async function adjustRow(tx: Tx, input: GroupInput, row: Row) {
  const { effectiveDate } = input.adjustment;
  const base = await currentCapacity(tx, input.tenantId, row.orgId!, effectiveDate);
  if (!base || base.versionId !== row.baseVersionId)
    throw new AppError('CONFLICT', '编制基线已变化', { reason: 'BASELINE_CHANGED' });
  // DEC-1142①：只写增量落点的字段，本级维护的方案不写含下级
  const moved = await movedCapacity(tx, input.tenantId, base, effectiveDate, row.delta);
  await updateCapacity(
    tx,
    establishmentContext(input, base.revision),
    base.id,
    { effectiveDate, ...moved },
    { deferConstraints: true },
  );
}

export function establishmentExecutor(scopeOf: ApplicantScopeOf): GroupExecutor {
  return async (tx, input) => {
    const { tenantId, adjustment } = input;
    const key = and(eq(table.tenantId, tenantId), eq(table.adjustmentId, adjustment.id), eq(table.id, input.group.id));
    const [row] = await tx.select().from(table).where(key);
    if (!row) throw new AppError('CONFLICT', '所依赖的同单明细未执行成功', { reason: 'DEPENDENCY_FAILED' });
    if (row.execPhase === 2) return 'done';
    const scope = applicantScopes(tx, scopeOf, input, adjustment);
    await scope.orgs(await establishmentOrganizations(tx, row));
    await lockEstablishment(tx, establishmentContext(input));
    // §5.7 E3：组首写前与提交 / 同意同一份写入计划复核（第 3 轮 P2-8），不靠写口各自的拒绝
    if (row.operation === 2 && row.orgId)
      await assertNoLaterEstablishmentVersions(tx, tenantId, [], adjustment.effectiveDate, undefined, {
        adjustOrgIds: [row.orgId],
        carried: [],
      });
    if (row.operation === 1) await createRow(tx, input, row, scope);
    else await adjustRow(tx, input, row);
    return 'done';
  };
}
