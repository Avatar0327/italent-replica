import {
  and,
  eq,
  orgAdjustmentOrgItems as orgs,
  orgAdjustmentPositionItems as table,
  orgAdjustmentTransferItems as transfers,
  type Tx,
} from '@italent/db';
import { AppError } from '../../../errors.js';
import { SYSTEM_USER_ID } from '../../../system-actor.js';
import { lockJobTenant } from '../../job/settings.js';
import type { JobInput, JobPatch } from '../../job/types.js';
import { createJobObject, updateJobObject } from '../../job/write-service.js';
import { readPositionAssignments } from '../../employment/personnel-reader.js';
import { lockOrganizationSettings } from '../../org/locks.js';
import type { GroupExecutor, GroupInput } from '../execution-groups.js';
import {
  copyPositionInput,
  isNewPosition,
  positionBase,
  positionOrganizations,
  positionPayload,
} from '../position-items.js';
import { movesOrg, stillReferenced } from '../position-moves.js';
import { applicantScopes, type ApplicantScopeOf } from './applicant-scope.js';

export const missingPositionDependency = () =>
  new AppError('CONFLICT', '所依赖的同单明细未执行成功', { reason: 'DEPENDENCY_FAILED' });

/**
 * 调动行引用的“职位明细”落成的正式职位。本组内的明细（停用转移的复制行，同事务里刚建出来、结果还没标成功）
 * 与已执行成功的同单明细都算；其余未成功的一律依赖失败。
 */
export async function resolvePositionId(tx: Tx, input: GroupInput, itemId: string) {
  const inGroup = input.group.items.some((item) => item.id === itemId);
  const [row] = await tx
    .select({ id: table.createdPositionId })
    .from(table)
    .where(
      and(
        eq(table.tenantId, input.tenantId),
        eq(table.adjustmentId, input.adjustment.id),
        eq(table.id, itemId),
        inGroup ? undefined : eq(table.executionResult, 1),
      ),
    );
  if (!row?.id) throw missingPositionDependency();
  return row.id;
}

type PositionRowData = typeof table.$inferSelect;

/**
 * 搬职位前的执行期复核（DEC-1082②，P2-3）：定稿后仍可能有人入职到原部门并指向它、或本单调动行还引用它；
 * 搬走会让这些任职指向别的部门的职位，所以此时仍有则失败，与保存、提交时的引用检查是同一口径。
 */
async function assertMoveHeld(tx: Tx, input: GroupInput, row: PositionRowData, baseOrgId: string | null) {
  const { tenantId, adjustment } = input;
  const [referenced] = await tx
    .select({ id: transfers.id })
    .from(transfers)
    .where(
      and(
        eq(transfers.tenantId, tenantId),
        eq(transfers.adjustmentId, adjustment.id),
        eq(transfers.positionId, row.targetPositionId!),
      ),
    )
    .limit(1);
  if (referenced) throw stillReferenced();
  const page = await readPositionAssignments(tx, {
    tenantId,
    positionId: row.targetPositionId!,
    asOf: adjustment.effectiveDate,
    limit: 500,
  });
  if (page.hasMore || page.items.some((item) => item.departmentId === baseOrgId)) throw stillReferenced();
}

/** 一条职位明细的落地（新增 / 复制 / 变更 / 停用共用）：组织与范围复核、基线、写职位；复制行记下新职位 ID。 */
export async function executePositionRow(tx: Tx, input: GroupInput, scopeOf: ApplicantScopeOf, row: PositionRowData) {
  const { tenantId, adjustment, timezone, now, commandId } = input;
  const { effectiveDate } = adjustment;
  const ctx = {
    tenantId,
    timezone,
    now,
    commandId,
    userId: SYSTEM_USER_ID,
    expectedRevision: 0,
    orgAdjustmentId: adjustment.id,
  };
  const key = and(eq(table.tenantId, tenantId), eq(table.adjustmentId, adjustment.id), eq(table.id, row.id));
  const scope = applicantScopes(tx, scopeOf, input, adjustment);
  await scope.orgs(await positionOrganizations(tx, row, effectiveDate));
  let orgId = row.orgId;
  if (row.orgItemId) {
    const [org] = await tx
      .select({ id: orgs.createdOrgId })
      .from(orgs)
      .where(
        and(
          eq(orgs.tenantId, tenantId),
          eq(orgs.adjustmentId, adjustment.id),
          eq(orgs.id, row.orgItemId),
          eq(orgs.executionResult, 1),
        ),
      );
    if (!org?.id) throw missingPositionDependency();
    orgId = org.id;
    await scope.createdOrg(orgId, row.orgItemId);
  }
  const base = await positionBase(tx, row, effectiveDate);
  if ((row.targetPositionId || row.sourcePositionId) && base?.versionId !== row.baseVersionId)
    throw new AppError('CONFLICT', '职位基线已变化', { reason: 'BASELINE_CHANGED' });
  const fields = { ...positionPayload(row), ...(orgId ? { orgId } : {}) };
  if (isNewPosition(row)) {
    const original = base ? copyPositionInput(base) : null;
    const parents = { ...original?.parents, ...fields.parents };
    const saved = await createJobObject(tx, ctx, 'positions', {
      ...original,
      ...fields,
      parents,
      startDate: effectiveDate,
    } as JobInput);
    await tx.update(table).set({ createdPositionId: saved.id }).where(key);
    return;
  }
  if (row.adjustType === 2 && movesOrg({ ...row, orgId: row.orgId, orgItemId: row.orgItemId }, base!.orgId ?? null))
    await assertMoveHeld(tx, input, row, base!.orgId ?? null);
  await updateJobObject(tx, { ...ctx, expectedRevision: base!.revision }, 'positions', row.targetPositionId!, {
    ...fields,
    effectiveDate,
  } as JobPatch);
}

export function positionExecutor(scopeOf: ApplicantScopeOf): GroupExecutor {
  return async (tx, input) => {
    const { tenantId, adjustment, timezone, now, commandId } = input;
    const ctx = {
      tenantId,
      timezone,
      now,
      commandId,
      userId: SYSTEM_USER_ID,
      expectedRevision: 0,
      orgAdjustmentId: adjustment.id,
    };
    // 职位写端口取 J → O，先取职务设置锁，避免与普通改职位倒序。
    await lockJobTenant(tx, ctx);
    await lockOrganizationSettings(tx, tenantId);
    const key = and(eq(table.tenantId, tenantId), eq(table.adjustmentId, adjustment.id), eq(table.id, input.group.id));
    const [row] = await tx.select().from(table).where(key);
    if (!row) throw missingPositionDependency();
    if (row.createdPositionId) return 'done';
    await executePositionRow(tx, input, scopeOf, row);
    return 'done';
  };
}
