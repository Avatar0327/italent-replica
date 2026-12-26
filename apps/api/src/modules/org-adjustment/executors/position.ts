import {
  and,
  eq,
  orgAdjustmentOrgItems as orgs,
  orgAdjustmentPartTimeItems as partTimes,
  orgAdjustmentPositionItems as table,
  orgAdjustmentTransferItems as transfers,
  type Tx,
} from '@italent/db';
import { AppError } from '../../../errors.js';
import { SYSTEM_USER_ID } from '../../../system-actor.js';
import { lockJobTenant } from '../../job/settings.js';
import type { JobRecord } from '../../job/read-model.js';
import type { JobInput, JobPatch } from '../../job/types.js';
import { createJobObject, updateJobObject } from '../../job/write-service.js';
import { hasPositionIncumbents } from '../../employment/personnel-reader.js';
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
 * DEC-1508：兼职在搬迁前执行，同单兼职仍引用原部门的职位时也不得搬走。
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
  const [partTime] = await tx
    .select({ id: partTimes.id })
    .from(partTimes)
    .where(
      and(
        eq(partTimes.tenantId, tenantId),
        eq(partTimes.adjustmentId, adjustment.id),
        eq(partTimes.positionId, row.targetPositionId!),
        eq(partTimes.executionResult, 1),
      ),
    )
    .limit(1);
  if (partTime) throw stillReferenced();
  // 按“职位 + 原部门”做存在性查询，不分页读任职（分页上限 200，P2-3）
  const query = {
    tenantId,
    positionId: row.targetPositionId!,
    asOf: adjustment.effectiveDate,
    departmentId: baseOrgId,
  };
  if (await hasPositionIncumbents(tx, query)) throw stillReferenced();
}

/** 职位写端口的执行身份：系统用户，带本单 ID（§7.6）；职务设置锁 J 也按它取。 */
export function jobWriteContext(input: GroupInput) {
  const { tenantId, timezone, now, commandId, adjustment } = input;
  return {
    tenantId,
    timezone,
    now,
    commandId,
    userId: SYSTEM_USER_ID,
    expectedRevision: 0,
    orgAdjustmentId: adjustment.id,
  };
}

/** 同单新增组织落成的正式部门；该行未执行成功即依赖失败。 */
export async function createdOrgId(tx: Tx, input: GroupInput, itemId: string) {
  const [org] = await tx
    .select({ id: orgs.createdOrgId })
    .from(orgs)
    .where(
      and(
        eq(orgs.tenantId, input.tenantId),
        eq(orgs.adjustmentId, input.adjustment.id),
        eq(orgs.id, itemId),
        eq(orgs.executionResult, 1),
      ),
    );
  if (!org?.id) throw missingPositionDependency();
  return org.id;
}

/** 一条职位明细的落地（新增 / 复制 / 变更 / 停用共用）：组织与范围复核、基线，之后才写职位。 */
export async function executePositionRow(tx: Tx, input: GroupInput, scopeOf: ApplicantScopeOf, row: PositionRowData) {
  const { effectiveDate } = input.adjustment;
  const scope = applicantScopes(tx, scopeOf, input, input.adjustment);
  await scope.orgs(await positionOrganizations(tx, row, effectiveDate));
  const orgId = row.orgItemId ? await createdOrgId(tx, input, row.orgItemId) : row.orgId;
  if (row.orgItemId) await scope.createdOrg(orgId!, row.orgItemId);
  const base = await positionBase(tx, row, effectiveDate);
  if ((row.targetPositionId || row.sourcePositionId) && base?.versionId !== row.baseVersionId)
    throw new AppError('CONFLICT', '职位基线已变化', { reason: 'BASELINE_CHANGED' });
  if (row.adjustType === 2 && movesOrg({ ...row, orgId: row.orgId, orgItemId: row.orgItemId }, base!.orgId ?? null))
    await assertMoveHeld(tx, input, row, base!.orgId ?? null);
  await writePositionRow(tx, input, row, orgId, base);
}

/**
 * 只写职位（调用方已完成范围、落点与基线复核）：新增 / 复制行按落点部门建职位并记下新职位 ID，其余按基线
 * revision 更新。停用转移组的写入段直接调用它（DEC-385③）。
 */
export async function writePositionRow(
  tx: Tx,
  input: GroupInput,
  row: PositionRowData,
  orgId: string | null,
  base: JobRecord | undefined,
) {
  const { tenantId, adjustment } = input;
  const { effectiveDate } = adjustment;
  const ctx = jobWriteContext(input);
  const fields = { ...positionPayload(row), ...(orgId ? { orgId } : {}) };
  if (!isNewPosition(row)) {
    const patch = { ...fields, effectiveDate } as JobPatch;
    await updateJobObject(tx, { ...ctx, expectedRevision: base!.revision }, 'positions', row.targetPositionId!, patch);
    return;
  }
  const original = base ? copyPositionInput(base) : null;
  const parents = { ...original?.parents, ...fields.parents };
  const created = { ...original, ...fields, parents, startDate: effectiveDate } as JobInput;
  const saved = await createJobObject(tx, ctx, 'positions', created);
  const key = and(eq(table.tenantId, tenantId), eq(table.adjustmentId, adjustment.id), eq(table.id, row.id));
  await tx.update(table).set({ createdPositionId: saved.id }).where(key);
}

export function positionExecutor(scopeOf: ApplicantScopeOf): GroupExecutor {
  return async (tx, input) => {
    const { tenantId, adjustment } = input;
    // 职位写端口取 J → O，先取职务设置锁，避免与普通改职位倒序。
    await lockJobTenant(tx, jobWriteContext(input));
    await lockOrganizationSettings(tx, tenantId);
    const key = and(eq(table.tenantId, tenantId), eq(table.adjustmentId, adjustment.id), eq(table.id, input.group.id));
    const [row] = await tx.select().from(table).where(key);
    if (!row) throw missingPositionDependency();
    if (row.createdPositionId) return 'done';
    await executePositionRow(tx, input, scopeOf, row);
    return 'done';
  };
}
