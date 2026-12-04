import { and, eq, orgAdjustmentOrgItems as orgs, orgAdjustmentPositionItems as table, type Tx } from '@italent/db';
import { AppError } from '../../../errors.js';
import { SYSTEM_USER_ID } from '../../../system-actor.js';
import { lockJobTenant } from '../../job/settings.js';
import type { JobInput, JobPatch } from '../../job/types.js';
import { createJobObject, updateJobObject } from '../../job/write-service.js';
import { lockOrganizationSettings } from '../../org/locks.js';
import type { GroupExecutor, GroupInput } from '../execution-groups.js';
import {
  copyPositionInput,
  isNewPosition,
  positionBase,
  positionOrganizations,
  positionPayload,
} from '../position-items.js';
import { applicantScopes, type ApplicantScopeOf } from './applicant-scope.js';

export const missingPositionDependency = () =>
  new AppError('CONFLICT', '所依赖的同单明细未执行成功', { reason: 'DEPENDENCY_FAILED' });

export async function resolvePositionId(tx: Tx, input: GroupInput, itemId: string) {
  const [row] = await tx
    .select({ id: table.createdPositionId })
    .from(table)
    .where(
      and(
        eq(table.tenantId, input.tenantId),
        eq(table.adjustmentId, input.adjustment.id),
        eq(table.id, itemId),
        eq(table.executionResult, 1),
      ),
    );
  if (!row?.id) throw missingPositionDependency();
  return row.id;
}

export function positionExecutor(scopeOf: ApplicantScopeOf): GroupExecutor {
  return async (tx, input) => {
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
    // 职位写端口取 J → O，先取职务设置锁，避免与普通改职位倒序。
    await lockJobTenant(tx, ctx);
    await lockOrganizationSettings(tx, tenantId);
    const key = and(eq(table.tenantId, tenantId), eq(table.adjustmentId, adjustment.id), eq(table.id, input.group.id));
    const [row] = await tx.select().from(table).where(key);
    if (!row) throw missingPositionDependency();
    if (row.createdPositionId) return 'done';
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
    } else {
      await updateJobObject(tx, { ...ctx, expectedRevision: base!.revision }, 'positions', row.targetPositionId!, {
        ...fields,
        effectiveDate,
      } as JobPatch);
    }
    return 'done';
  };
}
