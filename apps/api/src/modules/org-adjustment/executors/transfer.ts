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
  sealTransferLocks,
} from '../../employment/transfer-locks.js';
import type { EmploymentContext, EmploymentRecord } from '../../employment/types.js';
import { lockEstablishment } from '../../establishment/store.js';
import { lockOrganizationSettings } from '../../org/locks.js';
import { assertNoLaterEstablishmentVersions } from '../later-versions.js';
import { groupTree } from '../write-plan.js';
import { resolveTransferForm } from '../../transfer/configuration.js';
import { dutySubordinateIds, type LinkageOptions } from '../../transfer/linkage/input.js';
import { saveNewTransferLinkage } from '../../transfer/linkage/service.js';
import { createTransferCore, normalizeTransferInput } from '../../transfer/service.js';
import type { ExecutionOutcome, GroupExecutor, GroupInput } from '../execution-groups.js';
import { managerBasisHolds, NEW_HEAD_MANAGER } from '../head-change.js';
import { loadWorld, type ItemWorld } from '../item-tree.js';
import { loadAdjustment } from '../service.js';
import type { TransferItem } from '../transfer-items-store.js';
import { applicantScopes, applicantSubjectCheck, outOfScope, type ApplicantScopeOf } from './applicant-scope.js';
import { authorizeSourceOrg, type OrgSourceExecutor } from './context.js';
import { resolvePositionId } from './position.js';
import { applySameDayEntry } from './same-day-entry.js';
import { transferBaseline } from './transfer-baseline.js';

const table = orgAdjustmentTransferItems;

const baselineChanged = () => new AppError('CONFLICT', '员工任职基线已变化', { reason: 'BASELINE_CHANGED' });
const missingDependency = () => new AppError('CONFLICT', '所依赖的同单明细未执行成功', { reason: 'DEPENDENCY_FAILED' });

function isSameDayEntry(record: EmploymentRecord | null, date: string): record is EmploymentRecord {
  return record?.effectiveDate === date && ENTRY_KINDS.includes(record.kind);
}

async function groupRows(tx: Tx, input: GroupInput): Promise<TransferItem[]> {
  const ids = input.group.items.filter((item) => item.adjustType === 'transfer').map((item) => item.id);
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

/**
 * 停用转移组（§8.4，BE-11d2）：同一把组锁 / J 锁内严格三段（DEC-385③）——范围段、落点段只读，全部通过才进入
 * 写入段；写入段按依赖图 ① 复制职位 → ② 人员调动 → ③ 停用源职位 → ⑥ 停用组织（停用必须在人员迁出之后）。
 * 职位写端口取 J → O，故在组织设置锁之前先取 J（`lockJob`）。
 */
export interface StopGroupHooks {
  readonly lockJob: (tx: Tx, ctx: EmploymentContext) => Promise<unknown>;
  /** 范围段（逐行调动已由 `planRows` 复核）与落点段，按逐行已解析的正式部门重判；返回写入段。 */
  readonly plan: (tx: Tx, input: GroupInput, plans: readonly RowPlan[]) => Promise<StopWrites>;
  /** 没有调动行的停用组：同样三段，只是没有 ②。 */
  readonly idle: GroupExecutor;
}

export interface StopWrites {
  /** ① 落复制职位：调动行引用的职位明细随后才能解析成正式职位。 */
  readonly copies: () => Promise<void>;
  /** ③～⑥ 人员调动之后停用源职位与组织。 */
  readonly finish: () => Promise<ExecutionOutcome>;
}

export function transferExecutor(
  scopeOf: ApplicantScopeOf,
  executeSource?: OrgSourceExecutor,
  stop?: StopGroupHooks,
): GroupExecutor {
  const checkApplicant = applicantSubjectCheck(scopeOf);
  return async (tx, input) => {
    if (stop && !input.group.items.some((item) => item.adjustType === 'transfer')) return stop.idle(tx, input);
    // §7.5：阶段 1 只续任职分页。没有生成行的组织组直接走原执行器。
    if (
      executeSource &&
      (input.group.lead.execPhase === 1 || !input.group.items.some((item) => item.adjustType === 'transfer'))
    )
      return executeSource(tx, input);

    const { tenantId, timezone, now, commandId, adjustment } = input;
    const ctx: EmploymentContext = {
      tenantId,
      timezone,
      now,
      commandId,
      userId: SYSTEM_USER_ID,
      expectedRevision: 0,
      orgAdjustmentId: adjustment.id,
      orgAdjustmentGroup: input.establishment,
    };
    const planned = participantsOf(await groupRows(tx, input));
    const first = planned[0]!;
    const lockAdjustment = () =>
      tx.execute(sql`SELECT id FROM org_adjustments
        WHERE tenant_id=${tenantId} AND id=${adjustment.id}::uuid FOR UPDATE`);
    // §9.1：fencing 已由运行器取得。常规组先完成①②再取单据③与组织设置④；核心的员工锁只能重入。
    // 停用转移组要写职位（J），HR 直接改职位是 J → 员工，所以它先取 ③ → J 再逐人 SKIP LOCKED（从不排队等员工锁，
    // 不可能与 HR 的 J → 员工形成环，P2-9）。
    if (stop) {
      await lockAdjustment();
      await stop.lockJob(tx, ctx);
    }
    // 参与员工行锁被 HR 事务持有：本次尝试到此为止，什么都没写，下一时间槽重来（不等锁、不计失败）。
    if ((await lockPlanned(tx, ctx, first, planned.slice(1))) === 'busy') return 'busy';
    if (!stop) await lockAdjustment();
    await lockOrganizationSettings(tx, tenantId);
    const rows = await groupRows(tx, input);
    const actual = participantsOf(rows);
    if (actual.join() !== planned.join()) {
      throw new AppError('CONFLICT', '联动参与人员已变化，请刷新后重试', { reason: 'ORG_EMPLOYMENT_PLAN_CHANGED' });
    }
    await assertTransferPlanHeld(tx, ctx, first, planned.slice(1));
    await sealTransferLocks(tx, ctx);

    // 忙锁或接管后，排期开始时的成员状态不能用来授权本次 T1。
    if (executeSource && !(await checkApplicant(tx, adjustment, input))) throw outOfScope();
    const scope = applicantScopes(tx, scopeOf, input, adjustment);
    const sourceOrg = executeSource ? await authorizeSourceOrg(tx, input, scope) : undefined;
    const targets = await planRows(tx, input, scope, rows);
    const writes = await stop?.plan(tx, input, targets);
    // 先复核全组基线，再写任一任职；上一行联动可能已推进下一行的员工 revision。基线不看职位引用，
    // 所以排在解析职位明细之前（外部依赖已由运行器拦截），停用转移组的复制职位才能留到写入段再落。
    let executed: ItemWorld | undefined;
    for (const { row, source } of targets) {
      const employee = await lockEmploymentEmployee(tx, ctx, row.employeeId);
      const baseline = await transferBaseline(tx, input, row, source, employee.revision);
      if (!baseline) throw baselineChanged();
      if (row.generatedReason === NEW_HEAD_MANAGER) {
        executed ??= await executedWorld(tx, input);
        if (!(await managerBasisHolds(tx, executed, row))) throw baselineChanged();
      }
      // §8.3：同单分页可以解释基线推进；同日 / 跨日标记变化仍不能切换执行路径。
      if (isSameDayEntry(baseline, adjustment.effectiveDate) !== isSameDayEntry(source, adjustment.effectiveDate))
        throw baselineChanged();
    }
    await assertCarriedWritable(tx, ctx, input, targets);
    await writes?.copies();
    const plans = await resolvePositions(tx, input, targets);
    // §7.4 / §7.5：先按原任职基线检查，T1 写组织和生成调动，后续分页从已含新经理的快照追加任职。
    const outcome = executeSource ? await executeSource(tx, input, sourceOrg) : 'done';
    if (outcome === 'busy') return outcome;
    for (const { row, departmentId, source } of plans) {
      const revision = (await lockEmploymentEmployee(tx, ctx, row.employeeId)).revision;
      const current = { ...ctx, expectedRevision: revision, carriedAncestorScope: scope.carriedAncestorScope };
      if (isSameDayEntry(source, adjustment.effectiveDate)) {
        await applySameDayEntry(tx, current, row, source, departmentId);
      } else {
        await applyTransfer(tx, current, input, row, departmentId, source);
      }
    }
    return writes ? writes.finish() : outcome;
  };
}

/**
 * §5.7 E3 / §5.8：带编行在首个写入之前，按提交时同一份计划（调出侧含祖先回退、调入侧，写入日 E）在编制锁内复核，
 * 对象在 E 之后另有版本就整组失败，不留半套（P2-7）。与提交同一口径（第 3 轮 P2-8）：同日入职走原地改、不写编制，
 * 不计；祖先回退叠上本组自己的换上级（组织行先于调动行落库）。
 */
async function assertCarriedWritable(tx: Tx, ctx: EmploymentContext, input: GroupInput, targets: readonly RowPlan[]) {
  const date = input.adjustment.effectiveDate;
  const carried = targets
    .filter(({ row, source }) => row.withEstablishment && !isSameDayEntry(source, date))
    .map(({ source, departmentId }) => ({ sourceId: source?.fields.departmentId ?? null, targetId: departmentId }));
  if (!carried.length) return;
  await lockEstablishment(tx, ctx, { initializeDefault: false });
  const orgItemIds = input.group.items.filter((item) => item.adjustType === 2).map((item) => item.id);
  const tree = await groupTree(tx, input.tenantId, input.adjustment.id, orgItemIds);
  await assertNoLaterEstablishmentVersions(tx, input.tenantId, [], date, undefined, {
    adjustOrgIds: [],
    carried,
    tree,
  });
}

export interface RowPlan {
  readonly row: TransferItem;
  readonly source: EmploymentRecord | null;
  readonly departmentId: string;
}

/** 调动行引用的职位明细解析成正式职位；停用转移组的复制职位此时已由写入段 ① 落库。 */
async function resolvePositions(tx: Tx, input: GroupInput, targets: readonly RowPlan[]) {
  const plans: RowPlan[] = [];
  for (const plan of targets) {
    const itemId = plan.row.positionItemId;
    plans.push(
      itemId ? { ...plan, row: { ...plan.row, positionId: await resolvePositionId(tx, input, itemId) } } : plan,
    );
  }
  return plans;
}

/** 逐行复核申请人范围并解析目标部门（职位明细引用待复制行落成后再解析）；跳过已落地（含同日原地改）的行。 */
async function planRows(
  tx: Tx,
  input: GroupInput,
  scope: ReturnType<typeof applicantScopes>,
  rows: readonly TransferItem[],
): Promise<RowPlan[]> {
  const { tenantId, adjustment } = input;
  const plans: RowPlan[] = [];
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
    plans.push({ row, source, departmentId: department.id });
  }
  return plans;
}

/**
 * 设计 §2.5：保留本组来源行的拟调整内容；其他组织行只用本单已成功执行的行。
 * 上级未成功执行时按生效日现值复核经理，避免使用未落地的变更。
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
  return { ...world, items: world.items.filter((item) => item.id === input.group.id || ids.has(item.id)) };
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
  // §5.8：携带编制不逐条校验层级约束，由 `withEstablishmentGroup` 在组内全部写完后统一校验。
  await tx
    .update(table)
    .set({ createdBusinessId: business.id })
    .where(and(eq(table.tenantId, ctx.tenantId), eq(table.adjustmentId, input.adjustment.id), eq(table.id, row.id)));
}
