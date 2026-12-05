/**
 * R2-T08 §8.4 非空部门停用转移组（BE-11d2）：人员调动（含同日入职原地改部门）→ 停用源职位 → 停用组织。
 * 依赖图决定顺序：组织停用的空置校验要求整支已无人员与启用职位，所以停用放在最后；职位按 J → O 取锁，
 * 与 `positionExecutor` 同序。整组在运行器的同一 fenced 事务里，任一步失败整组回滚（含人员调动）。
 */
import { and, eq, inArray, orgAdjustmentOrgItems, orgAdjustmentPositionItems as table, type Tx } from '@italent/db';
import { AppError } from '../../../errors.js';
import { SYSTEM_USER_ID } from '../../../system-actor.js';
import { lockJobTenant } from '../../job/settings.js';
import type { JobPatch } from '../../job/types.js';
import { updateJobObject } from '../../job/write-service.js';
import { lockOrganizationSettings } from '../../org/locks.js';
import { copyHolds, placementHolds } from '../deactivation-transfer.js';
import type { GroupExecutor, GroupInput } from '../execution-groups.js';
import { positionBase, positionOrganizations, positionPayload } from '../position-items.js';
import { DEACTIVATION_TRANSFER } from '../transfer-items.js';
import { applicantScopes, type ApplicantScopeOf } from './applicant-scope.js';
import { orgDeactivateExecutor } from './org-change.js';
import { executePositionRow, missingPositionDependency } from './position.js';
import { transferExecutor, type RowPlan } from './transfer.js';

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
  const ids = input.group.items
    .filter((item) => item.adjustType === 'position' && item.operation === 3)
    .map((item) => item.id);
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

const baselineChanged = () => new AppError('CONFLICT', '职位匹配依据已变化', { reason: 'BASELINE_CHANGED' });

/** 本组内由停用行生成的职位行（复制行 / 停用行），取本事务内的最新值。 */
async function groupedPositions(tx: Tx, input: GroupInput) {
  const { tenantId, adjustment, group } = input;
  const ids = group.items.filter((item) => item.adjustType === 'position').map((item) => item.id);
  if (!ids.length) return [];
  return tx
    .select()
    .from(table)
    .where(and(eq(table.tenantId, tenantId), eq(table.adjustmentId, adjustment.id), inArray(table.id, ids)))
    .orderBy(table.seq);
}

/** 同单新增组织落成的正式部门；该行未执行成功即依赖失败。 */
async function createdOrg(tx: Tx, input: GroupInput, itemId: string) {
  const [created] = await tx
    .select({ id: orgAdjustmentOrgItems.createdOrgId })
    .from(orgAdjustmentOrgItems)
    .where(
      and(
        eq(orgAdjustmentOrgItems.tenantId, input.tenantId),
        eq(orgAdjustmentOrgItems.adjustmentId, input.adjustment.id),
        eq(orgAdjustmentOrgItems.id, itemId),
        eq(orgAdjustmentOrgItems.executionResult, 1),
      ),
    );
  if (!created?.id) throw missingPositionDependency();
  return created.id;
}

/**
 * 停用行自己的“转移到”目标（P2-2）：人员可能都被分批改去了别处、或根本没有人员，只有职位行，
 * 所以不能只靠逐行调动的范围复核；这里按申请人当时的范围复核本组的转移目标，范围外整组失败。
 */
async function assertLeadTarget(tx: Tx, input: GroupInput, scopeOf: ApplicantScopeOf) {
  const lead = input.group.lead;
  if (lead.adjustType !== 3) return;
  const scope = applicantScopes(tx, scopeOf, input, input.adjustment);
  if (lead.transferToOrgId) await scope.orgs([lead.transferToOrgId]);
  else if (lead.transferToItemId)
    await scope.createdOrg(await createdOrg(tx, input, lead.transferToItemId), lead.transferToItemId);
}

/**
 * 组锁之后、基线比对与任何写入之前（§6.3 第 524 行，P2-2）：先复核停用行自身目标的申请人范围（逐行目标已由
 * `planRows` 复核），再按逐行已解析的正式部门 ID 重判落点（P2-4）——与已存引用不一致即整组失败；每条待落的复制行
 * 也按其正式落点部门复核“仍无同名职位”，之后才落成正式职位。持有 J 锁，判到写入之间没有别的职位写入。
 * 只有职位行的分支没有 `plans`，同样经过这里（`finish`）。
 */
async function preparePlacements(tx: Tx, input: GroupInput, scopeOf: ApplicantScopeOf, plans: readonly RowPlan[]) {
  await assertLeadTarget(tx, input, scopeOf);
  const copies = (await groupedPositions(tx, input)).filter((row) => row.adjustType === 4);
  const date = input.adjustment.effectiveDate;
  for (const { row, departmentId } of plans) {
    if (row.generatedReason !== DEACTIVATION_TRANSFER) continue;
    if (!(await placementHolds(tx, input.tenantId, date, row, copies, departmentId))) throw baselineChanged();
  }
  for (const row of copies) {
    if (row.createdPositionId) continue;
    const orgId = row.orgItemId ? await createdOrg(tx, input, row.orgItemId) : row.orgId;
    if (!(await copyHolds(tx, input.tenantId, date, row, orgId))) throw baselineChanged();
    await executePositionRow(tx, input, scopeOf, row);
  }
}

export function deactivationGroupExecutor(scopeOf: ApplicantScopeOf): GroupExecutor {
  const deactivate = orgDeactivateExecutor(scopeOf);
  return transferExecutor(scopeOf, undefined, {
    lockJob: (tx, ctx) => lockJobTenant(tx, ctx),
    prepare: (tx, input, plans) => preparePlacements(tx, input, scopeOf, plans),
    finish: async (tx, input) => {
      await lockJobTenant(tx, jobContext(input));
      await lockOrganizationSettings(tx, input.tenantId);
      if (!input.group.items.some((item) => item.adjustType === 'transfer'))
        await preparePlacements(tx, input, scopeOf, []);
      await disableSourcePositions(tx, input, scopeOf);
      return deactivate(tx, input);
    },
  });
}
