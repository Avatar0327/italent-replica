/**
 * R2-T08 §8.4 非空部门停用转移组（BE-11d2）：人员调动（含同日入职原地改部门）→ 停用源职位 → 停用组织。
 * 依赖图决定顺序：组织停用的空置校验要求整支已无人员与启用职位，所以停用放在最后；职位按 J → O 取锁，
 * 与 `positionExecutor` 同序。整组在运行器的同一 fenced 事务里，任一步失败整组回滚（含人员调动）。
 */
import { and, eq, inArray, orgAdjustmentPositionItems as table, type Tx } from '@italent/db';
import { AppError } from '../../../errors.js';
import { SYSTEM_USER_ID } from '../../../system-actor.js';
import { lockJobTenant } from '../../job/settings.js';
import type { JobPatch } from '../../job/types.js';
import { updateJobObject } from '../../job/write-service.js';
import { lockOrganizationSettings } from '../../org/locks.js';
import type { GroupExecutor, GroupInput } from '../execution-groups.js';
import { positionBase, positionOrganizations, positionPayload } from '../position-items.js';
import { applicantScopes, type ApplicantScopeOf } from './applicant-scope.js';
import { orgDeactivateExecutor } from './org-change.js';
import { transferExecutor } from './transfer.js';

function jobContext(input: GroupInput) {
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

/** 本组的职位停用行：基线（版本）不变才停；申请人范围按职位所属组织复核。 */
async function disableSourcePositions(tx: Tx, input: GroupInput, scopeOf: ApplicantScopeOf) {
  const ids = input.group.items.filter((item) => item.adjustType === 'position').map((item) => item.id);
  if (!ids.length) return;
  const { tenantId, adjustment } = input;
  const rows = await tx
    .select()
    .from(table)
    .where(and(eq(table.tenantId, tenantId), eq(table.adjustmentId, adjustment.id), inArray(table.id, ids)))
    .orderBy(table.seq);
  const scope = applicantScopes(tx, scopeOf, input, adjustment);
  const ctx = jobContext(input);
  for (const row of rows) {
    await scope.orgs(await positionOrganizations(tx, row, adjustment.effectiveDate));
    const base = await positionBase(tx, row, adjustment.effectiveDate);
    if (base?.versionId !== row.baseVersionId)
      throw new AppError('CONFLICT', '职位基线已变化', { reason: 'BASELINE_CHANGED' });
    await updateJobObject(tx, { ...ctx, expectedRevision: base.revision }, 'positions', row.targetPositionId!, {
      ...positionPayload(row),
      effectiveDate: adjustment.effectiveDate,
    } as JobPatch);
  }
}

export function deactivationGroupExecutor(scopeOf: ApplicantScopeOf): GroupExecutor {
  const deactivate = orgDeactivateExecutor(scopeOf);
  return transferExecutor(scopeOf, undefined, {
    lockJob: (tx, ctx) => lockJobTenant(tx, ctx),
    finish: async (tx, input) => {
      await lockJobTenant(tx, jobContext(input));
      await lockOrganizationSettings(tx, input.tenantId);
      await disableSourcePositions(tx, input, scopeOf);
      return deactivate(tx, input);
    },
  });
}
