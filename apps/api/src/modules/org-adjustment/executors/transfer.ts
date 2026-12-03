/** R2-T08 §7.4 / §8.3：跨日调动沿用任职、编制和调动联动的事务内端口。 */
import { and, eq, inArray, orgAdjustmentOrgItems, orgAdjustmentTransferItems, sql, type Tx } from '@italent/db';
import { AppError } from '../../../errors.js';
import { SYSTEM_USER_ID } from '../../../system-actor.js';
import { ENTRY_KINDS } from '../../employment/employee-status.js';
import { findCurrentRecord } from '../../employment/read-model.js';
import { lockEmploymentEmployee, rowsOf } from '../../employment/record-store.js';
import {
  assertTransferPlanHeld,
  existingTransferEmployees,
  lockTransferParticipants,
} from '../../employment/transfer-locks.js';
import type { EmploymentContext, EmploymentRecord } from '../../employment/types.js';
import { lockOrganizationSettings } from '../../org/locks.js';
import { resolveTransferForm } from '../../transfer/configuration.js';
import { dutySubordinateIds, type LinkageOptions } from '../../transfer/linkage/input.js';
import { saveNewTransferLinkage } from '../../transfer/linkage/service.js';
import { createTransferCore, normalizeTransferInput } from '../../transfer/service.js';
import type { GroupExecutor, GroupInput } from '../execution-groups.js';
import { managerBasisHolds, NEW_HEAD_MANAGER } from '../head-change.js';
import { loadWorld, type ItemWorld } from '../item-tree.js';
import { loadAdjustment } from '../service.js';
import type { TransferItem } from '../transfer-items-store.js';
import { applicantScopes, type ApplicantScopeOf } from './applicant-scope.js';
import { resolvePositionId } from './position.js';
import { applySameDayEntry } from './same-day-entry.js';

const table = orgAdjustmentTransferItems;

const baselineChanged = () => new AppError('CONFLICT', '员工任职基线已变化', { reason: 'BASELINE_CHANGED' });
const missingDependency = () => new AppError('CONFLICT', '所依赖的同单明细未执行成功', { reason: 'DEPENDENCY_FAILED' });

async function groupRows(tx: Tx, input: GroupInput): Promise<TransferItem[]> {
  const ids = input.group.items.map((item) => item.id);
  const rows = await tx
    .select()
    .from(table)
    .where(and(eq(table.tenantId, input.tenantId), eq(table.adjustmentId, input.adjustment.id), inArray(table.id, ids)))
    .orderBy(table.seq);
  if (rows.length !== ids.length) throw baselineChanged();
  // 表内值由调动明细的写服务规范化。本片由内部夹具写入同一 LinkageOptions 形状。
  return rows.map((row) => ({ ...row, linkage: row.linkage as LinkageOptions | null }));
}

const participantsOf = (rows: readonly TransferItem[]) =>
  [...new Set(rows.flatMap((row) => [row.employeeId, ...dutySubordinateIds(row.linkage)]))].sort();

export function transferExecutor(scopeOf: ApplicantScopeOf): GroupExecutor {
  return async (tx, input) => {
    const { tenantId, timezone, now, commandId, adjustment } = input;
    const ctx: EmploymentContext = {
      tenantId,
      timezone,
      now,
      commandId,
      userId: SYSTEM_USER_ID,
      expectedRevision: 0,
      orgAdjustmentId: adjustment.id,
    };
    const planned = participantsOf(await groupRows(tx, input));
    const first = planned[0]!;
    const locked = await lockPlanned(tx, ctx, first, planned.slice(1));
    // 参与员工行锁被 HR 事务持有：本次尝试到此为止，什么都没写，下一时间槽重来（不等锁、不计失败）。
    if (locked === 'busy') return 'busy';
    // §9.1：fencing 已由运行器取得。先完成①②，再取单据③与组织设置④；核心的员工锁只能重入。
    await tx.execute(sql`SELECT id FROM org_adjustments
      WHERE tenant_id=${tenantId} AND id=${adjustment.id}::uuid FOR UPDATE`);
    await lockOrganizationSettings(tx, tenantId);
    const rows = await groupRows(tx, input);
    const actual = participantsOf(rows);
    if (actual.join() !== planned.join()) {
      throw new AppError('CONFLICT', '联动参与人员已变化，请刷新后重试', { reason: 'ORG_EMPLOYMENT_PLAN_CHANGED' });
    }
    await assertTransferPlanHeld(tx, ctx, first, planned.slice(1));

    const scope = applicantScopes(tx, scopeOf, input, adjustment);
    const plans: { row: TransferItem; source: EmploymentRecord | null; departmentId: string }[] = [];
    for (const row of rows) {
      if (row.createdBusinessId || row.inPlaceBusinessId) continue;
      const department = await targetDepartment(tx, input, row);
      const source = await findCurrentRecord(tx, tenantId, row.employeeId, adjustment.effectiveDate);
      await scope.orgs([
        source?.fields.departmentId,
        ...(row.linkage?.dutyTransfer?.orgRoles.map((role) => role.orgId) ?? []),
      ]);
      if (department.itemId) await scope.createdOrg(department.id, department.itemId);
      else await scope.orgs([department.id]);
      await scope.employee(row.employeeId, source);
      for (const id of dutySubordinateIds(row.linkage)) {
        await scope.employee(id, await findCurrentRecord(tx, tenantId, id, adjustment.effectiveDate));
      }
      if (row.linkage?.contract) await scope.contract(row.employeeId, row.linkage.contract.targetId);
      const positionId = row.positionItemId ? await resolvePositionId(tx, input, row.positionItemId) : row.positionId;
      plans.push({ row: { ...row, positionId }, source, departmentId: department.id });
    }
    // 先复核全组基线，再写任一任职；上一行联动可能已推进下一行的员工 revision。
    let executed: ItemWorld | undefined;
    for (const { row, source } of plans) {
      const employee = await lockEmploymentEmployee(tx, ctx, row.employeeId);
      if (source?.id !== row.baseRecordId || employee.revision !== row.baseEmployeeRevision) throw baselineChanged();
      if (row.generatedReason === NEW_HEAD_MANAGER) {
        executed ??= await executedWorld(tx, input);
        if (!(await managerBasisHolds(tx, executed, row))) throw baselineChanged();
      }
    }
    for (const { row, departmentId, source } of plans) {
      const revision = (await lockEmploymentEmployee(tx, ctx, row.employeeId)).revision;
      const current = { ...ctx, expectedRevision: revision };
      // 基线已在闭包锁内按记录 ID 和员工 revision 复核（DEC-1024）。
      if (source?.effectiveDate === adjustment.effectiveDate && ENTRY_KINDS.includes(source.kind)) {
        await applySameDayEntry(tx, current, row, source, departmentId);
      } else {
        await applyTransfer(tx, current, input, row, departmentId, source);
      }
    }
    return 'done';
  };
}

/**
 * 生成行的依据按“生效日现值 + 本单已执行成功的组织行”复核（第 5 轮 P2-06，设计 §2.5）：本单上级行先行执行成功时
 * 按它，未执行成功或被单外改过时按库里生效日的现值，与行里存的经理不一致即记 BASELINE_CHANGED，不写旧经理。
 */
async function executedWorld(tx: Tx, input: GroupInput): Promise<ItemWorld> {
  const { tenantId, adjustment } = input;
  const view = await loadAdjustment(tx, tenantId, adjustment.id);
  if (!view) throw baselineChanged();
  const items = orgAdjustmentOrgItems;
  const done = await tx
    .select({ id: items.id })
    .from(items)
    .where(and(eq(items.tenantId, tenantId), eq(items.adjustmentId, adjustment.id), eq(items.executionResult, 1)));
  const ids = new Set(done.map((item) => item.id));
  const world = await loadWorld(tx, tenantId, view);
  return { ...world, items: world.items.filter((item) => ids.has(item.id)) };
}

/**
 * 定时器共享时间槽，不排队等 HR 事务的员工锁：按 UUID 逐行 SKIP LOCKED 取锁，首个被占即返回 'busy'。
 * SKIP LOCKED 分不清“被占”与“不存在”，所以先用不取锁的普通读把不存在的人按原阻塞路径的口径报业务失败，
 * 不让它们变成永远 busy。
 */
async function lockPlanned(tx: Tx, ctx: EmploymentContext, first: string, rest: readonly string[]) {
  const present = new Set(await existingTransferEmployees(tx, ctx, [first, ...rest]));
  if (!present.has(first)) throw new AppError('NOT_FOUND', '员工不存在');
  if (rest.some((id) => !present.has(id)))
    throw new AppError('VALIDATION_FAILED', '联动人员不可用', { reason: 'TRANSFER_PERSON_NOT_ELIGIBLE' });
  const outcome = await lockTransferParticipants(tx, ctx, first, rest, { lockBusinessHeads: true, skipLocked: true });
  return outcome === 'acquired' ? 'acquired' : 'busy';
}

async function targetDepartment(tx: Tx, input: GroupInput, row: TransferItem) {
  if (row.departmentId) return { id: row.departmentId };
  if (!row.departmentItemId) throw missingDependency();
  const [target] = rowsOf<{ created_org_id: string | null }>(
    await tx.execute(sql`
    SELECT created_org_id FROM org_adjustment_org_items
    WHERE tenant_id=${input.tenantId} AND adjustment_id=${input.adjustment.id}::uuid
      AND id=${row.departmentItemId}::uuid AND adjust_type=1 AND execution_result=1
  `),
  );
  if (!target?.created_org_id) throw missingDependency();
  return { id: target.created_org_id, itemId: row.departmentItemId };
}

/**
 * 虚线经理（§8.2 生成行不动它）：明细指定了就按明细；生成行没指定时，表单可编辑才把生效日现行值作为输入带上
 * （可编辑字段未必自动带出，不带会被清空）；只读 / 隐藏 / 未配置时不当输入传（会被当作人工输入拒绝，P2-04），
 * 交给任职继承按表单规则沿用前驱的值（employment/inheritance.ts applyPresetInheritance）。
 */
async function keptDotted(tx: Tx, ctx: EmploymentContext, row: TransferItem, source: EmploymentRecord | null) {
  if (row.dottedManagerId !== null || row.dottedManagerSpecified) return { dottedManagerId: row.dottedManagerId };
  if (!row.generatedByItemId || !source?.fields.dottedManagerId) return {};
  const form = await resolveTransferForm(tx, ctx.tenantId, row.formId);
  return form.fieldModes['preset:dottedManagerId'] === 'editable'
    ? { dottedManagerId: source.fields.dottedManagerId }
    : {};
}

async function applyTransfer(
  tx: Tx,
  ctx: EmploymentContext,
  input: GroupInput,
  row: TransferItem,
  departmentId: string,
  source: EmploymentRecord | null,
) {
  const dotted = await keptDotted(tx, ctx, row, source);
  // 类型与表单由调用方显式提供；任职 change_type 只标识组织调整来源。
  const normalized = await normalizeTransferInput(tx, ctx, {
    initiator: 'hr',
    transferTypeCode: row.transferTypeCode,
    ...(row.reasonCode ? { reasonCode: row.reasonCode } : {}),
    mode: 'direct',
    effectiveDate: input.adjustment.effectiveDate,
    formId: row.formId,
    fields: {
      departmentId,
      positionId: row.positionId,
      postId: row.postId,
      levelId: row.levelId,
      directManagerId: row.directManagerId,
      ...dotted,
    },
  });
  const form = await resolveTransferForm(tx, ctx.tenantId, normalized.employment.formId);
  const { business } = await createTransferCore(
    tx,
    ctx,
    row.employeeId,
    { ...normalized, withEstablishment: row.withEstablishment },
    {
      processCode: form.processCode,
      orgAdjustment: true,
      saveLinkage: (target) => saveNewTransferLinkage(tx, ctx, target, row.linkage),
    },
  );
  // §5.8：本片不传组收集器；编制即时校验失败由运行器回滚本组。
  await tx
    .update(table)
    .set({ createdBusinessId: business.id })
    .where(and(eq(table.tenantId, ctx.tenantId), eq(table.adjustmentId, input.adjustment.id), eq(table.id, row.id)));
}
