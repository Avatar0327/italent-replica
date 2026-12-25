/** R2-T08 §6.3 / §7.4 / §8.5：独立兼职明细，一行一个 fenced 事务。 */
import { and, eq, orgAdjustmentPartTimeItems as table, sql, type Tx } from '@italent/db';
import type { PartTimeServiceType } from '@italent/domain';
import { AppError } from '../../../errors.js';
import { SYSTEM_USER_ID } from '../../../system-actor.js';
import { sequenceForNewPost } from '../../employment/field-derivations.js';
import { loadPartTime, type PartTimeRecordDto } from '../../employment/part-time/read.js';
import { createPartTime, departmentHeadOn, type CreatePartTimeInput } from '../../employment/part-time/service.js';
import { PART_TIME_TRANSFER_PORT } from '../../employment/part-time/transfer-port.js';
import { findCurrentRecord } from '../../employment/read-model.js';
import {
  assertTransferPlanHeld,
  existingTransferEmployees,
  lockTransferParticipants,
  sealTransferLocks,
} from '../../employment/transfer-locks.js';
import type { EmploymentContext } from '../../employment/types.js';
import { loadJobObject } from '../../job/read-model.js';
import { lockOrganizationSettings } from '../../org/locks.js';
import type { GroupExecutor, GroupInput } from '../execution-groups.js';
import { partTimeSources, sourceIds, type PartTimeItem } from '../part-time-items.js';
import { applicantScopes, type ApplicantScopeOf } from './applicant-scope.js';
import { createdOrgId, resolvePositionId } from './position.js';

const changed = () =>
  new AppError('CONFLICT', '兼职记录在添加明细后已被修改，请重新添加', { reason: 'BASELINE_CHANGED' });

export function partTimeExecutor(scopeOf: ApplicantScopeOf): GroupExecutor {
  return async (tx, input) => {
    const { tenantId, timezone, now, commandId, adjustment, group } = input;
    if (group.lead.adjustType !== 'part_time') throw changed();
    const { employeeId } = group.lead;
    const ctx: EmploymentContext = {
      tenantId,
      timezone,
      now,
      commandId,
      userId: SYSTEM_USER_ID,
      expectedRevision: 0,
      orgAdjustmentId: adjustment.id,
    };
    if (!(await existingTransferEmployees(tx, ctx, [employeeId])).length) throw new AppError('NOT_FOUND', '员工不存在');
    // 同调动组：员工闭包与业务头先于单据和组织设置；后续端口只重入员工锁。
    const locked = await lockTransferParticipants(tx, ctx, employeeId, [], {
      lockBusinessHeads: true,
      skipLocked: true,
    });
    if (locked !== 'acquired') return 'busy';
    await tx.execute(sql`SELECT id FROM org_adjustments
      WHERE tenant_id=${tenantId} AND id=${adjustment.id}::uuid FOR UPDATE`);
    await lockOrganizationSettings(tx, tenantId);
    const key = and(eq(table.tenantId, tenantId), eq(table.adjustmentId, adjustment.id), eq(table.id, group.id));
    const [row] = await tx.select().from(table).where(key);
    if (!row) throw changed();
    if (row.employeeId !== employeeId)
      throw new AppError('CONFLICT', '联动参与人员已变化，请刷新后重试', { reason: 'ORG_EMPLOYMENT_PLAN_CHANGED' });
    if (row.createdRecordId) return 'done';
    await assertTransferPlanHeld(tx, ctx, employeeId, []);
    await sealTransferLocks(tx, ctx);

    const date = adjustment.effectiveDate;
    const scope = applicantScopes(tx, scopeOf, input, adjustment);
    await scope.employee(employeeId, await findCurrentRecord(tx, tenantId, employeeId, date));
    const sources = await partTimeSources(tx, tenantId, sourceIds([row]), date);
    const source = sources.get(row.partTimeRecordId ?? '');
    await scope.orgs([source?.departmentId, row.departmentId]);
    const departmentId = row.departmentItemId ? await createdOrgId(tx, input, row.departmentItemId) : row.departmentId;
    if (row.departmentItemId) await scope.createdOrg(departmentId!, row.departmentItemId);
    if (row.partTimeRecordId && (source?.employeeId !== employeeId || source.base?.revision !== row.baseRecordRevision))
      throw changed();
    const positionId = row.positionItemId ? await resolvePositionId(tx, input, row.positionItemId) : row.positionId;
    const old = await endOriginal(tx, ctx, row);
    if (row.operation === 2) return 'done';

    const creation: CreatePartTimeInput = {
      ...(old && (await inherited(tx, input, old, positionId))),
      employeeId,
      departmentId: departmentId!,
      positionId,
      startDate: date,
      endDate: old ? (old.endDate && old.endDate >= date ? old.endDate : null) : row.endDate,
      serviceType: old ? (old.serviceType as PartTimeServiceType) : 'part_time',
      directManagerId: await manager(tx, input, departmentId!, employeeId),
    };
    const created = await createPartTime(tx, ctx, creation, old?.id);
    await tx.update(table).set({ createdRecordId: created.id }).where(key);
    return 'done';
  };
}

/** 先保存结束前的最新快照，再缩短原期限，给外派 / 借调释放区间。 */
async function endOriginal(tx: Tx, ctx: EmploymentContext, row: PartTimeItem) {
  const { partTimeRecordId: recordId, employeeId } = row;
  if (!recordId) return null;
  const old = await loadPartTime(tx, ctx, recordId);
  if (!old) throw changed();
  await PART_TIME_TRANSFER_PORT.end(tx, ctx, { employeeId, recordId, endDate: row.endDate!, itemId: row.id });
  return old;
}

async function manager(tx: Tx, input: GroupInput, departmentId: string, employeeId: string) {
  const head = await departmentHeadOn(tx, input.tenantId, departmentId, input.adjustment.effectiveDate);
  return head === employeeId ? null : head;
}

/** DEC-1504：不带原部门的负责人、下属联动和直线经理。只有新职位指定不同职务才重算职级与序列。 */
async function inherited(tx: Tx, input: GroupInput, old: PartTimeRecordDto, positionId: string | null) {
  const { tenantId, adjustment } = input;
  const date = adjustment.effectiveDate;
  const { postId, levelId, sequenceId, dottedManagerId, employmentForm, employmentType } = old.fields;
  const keep = { dottedManagerId, employmentForm, employmentType, customFields: old.customFields };
  const position = positionId ? await loadJobObject(tx, tenantId, 'positions', positionId, date) : null;
  const next = position?.postId;
  if (typeof next !== 'string' || next === postId) return { ...keep, postId, levelId, sequenceId };
  return {
    ...keep,
    postId: next,
    levelId: null,
    sequenceId: await sequenceForNewPost(tx, tenantId, { postId: next }, date),
  };
}
