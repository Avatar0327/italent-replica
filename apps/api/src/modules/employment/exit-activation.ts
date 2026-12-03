import { exitFollowingRecords, assertNoLaterExitRecords } from './exit-later-records.js';
/**
 * 离职生效单一编排器（R2-T03 设计 §5.1，批 B3-1）：approved → effective 的唯一路径。
 * 顺序 0a 前序 → 0 最终日期 → 0b 顺延后重验 → 0c 在职段延长校验 → 1 作废在途申请 → 2 版本链落地 → 3 编制 →
 * 4 合同 → 6 职责转交 → 7 状态 / 审计 → 8 后续任务端口。步骤 0a 以外全部在一个保存点内：
 * 任一步业务规则拒绝即整体回滚，只留一条 failed 尝试（DEC-052）；存储不可用原样抛出、不记失败。
 * 入口：审批通过 / 直接保存（activateIfDue）、调度与 HR 重试（activation-service 按队列逐条调用）、activate 端口（transitions.ts）。
 * 退休（R2-T04 §4）走同一编排器，差异只有：要求 retirement_requests 扩展行、审计动作名、版本链落地后回写实际退休日期
 * 并按快照 P 重派生退休类型（R-1，保存点内），同时返聘的退休在合同端口之后生成返聘（R-2，§8.3），事件带 kind / reEmployed。
 */
import { randomUUID } from 'node:crypto';
import { and, eq, exitEffects, sql, type Tx } from '@italent/db';
import { addDays, resolveLateLeave, tenantLocalDate, type TimelineSegment } from '@italent/domain';
import { AppError } from '../../errors.js';
import { activationFailureOf, ruleRejection } from './activation-checks.js';
import {
  activationPredecessors,
  PREDECESSOR_FAILED,
  recordActivationAttempt,
  unresolvedPredecessor,
  type ActivationTrigger,
} from './activation-store.js';
import { auditEmployment } from './context.js';
import { handleContractsOnExitEffective } from './exit-contract-effects.js';
import { settleExitDuties } from './exit-duty-clear.js';
import { runExitEffectiveHooks, type ExitActivationSource } from './exit-confirmation.js';
// 订阅方在加载时登记到 effective 端口（F-229 作废在途考核）；编排器是唯一调用端口的地方，随它一起加载
import './exit-void-assessments.js';
import '../onboarding/integration-process-exit.js';
import './exit-terminate-flows.js';
// 离职生效写黑名单（BE-8b1）同样订阅 effective 端口
import './exit-blacklist.js';
// 交接自动发起（BE-8b2，DM-R14）订阅 onConfirmed、撤销离职终止交接订阅 onCancelled，随入口一起加载
import './exit-handover.js';
import {
  exitSourceOf,
  isExitKind,
  loadExitRequest,
  isOverLimitAck,
  pendingTransferAckSet,
  regularizationBlocker,
  VOID_LIMIT,
  type AckRecord,
} from './exit-gate.js';
import {
  assertExtendedEmploymentAvailable,
  assertNoNewEstablishmentOccupancy,
  loadTimelineSegments,
} from './exit-projection.js';
import {
  lockExitOrganizationResources,
  lockOtherBusinessHeads,
  releaseVoidedEstablishment,
  voidInFlightApplications,
  voidLandedTransfers,
  type VoidedApplication,
} from './exit-void-applications.js';
import { assertInternEndable } from './intern-eligibility.js';
import { assertNoRebuildRequired } from './late-transfer.js';
import { loadRetirementRequest, rederiveRetireType } from './retirement-application.js';
import { createRetirementRehire } from './retirement-rehire.js';
import { blockingPredecessors } from './linkage-dependency.js';
import {
  bumpEmploymentBusiness,
  insertEmploymentRow,
  lockEmploymentBusiness,
  rowsOf,
  type LockedEmploymentBusiness,
} from './record-store.js';
import { detachFutureTransfers, loadPlannedEffectiveDate } from './timeline.js';
import { lockTransferParticipants } from './transfer-locks.js';
import type { EmploymentContext } from './types.js';
import { appendEmploymentState, materializeEmploymentRecord } from './write-service.js';
import { appendEmployee, employeeSnapshot } from '../personnel/employee-write.js';

export interface ExitActivationOptions {
  readonly trigger: ActivationTrigger;
  /**
   * 缺省按离职单判定（exitSourceOf）：直接离职为 direct，申请为 approval，变动类型“实习结束”的直接离职为 free_direct。
   * free_direct = 免审批直接生效（DEC-593，BE-6b 结束实习：次日生效，类型 / 原因为空，不发交接）。
   */
  readonly source?: ExitActivationSource;
}

export type ExitActivationResult =
  | {
      readonly outcome: 'effective';
      readonly lastWorkDate: string;
      readonly effectiveDate: string;
      readonly postponed: boolean;
    }
  /** 前序尚未执行：审批落地不落地、不记尝试，留给调度按队列推进（§5.1 0a）。 */
  | { readonly outcome: 'pending'; readonly blockedByBusinessId: string }
  | { readonly outcome: 'suspended'; readonly reason: typeof PREDECESSOR_FAILED; readonly blockedByBusinessId: string }
  | { readonly outcome: 'failed'; readonly reason: string; readonly detail: Record<string, unknown> };

type ExitRow = NonNullable<Awaited<ReturnType<typeof loadExitRequest>>>;

/** 步骤 0：迟到判定（调用 resolveLateLeave）与简单顺延。区间非空 fail-closed；顺延只追加系统修订载荷版本，人工日期留在前一版本。 */
export async function postponeLateExit(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  planned: string,
  executionDate: string,
): Promise<{ postponed: boolean; lastWorkDate: string; effectiveDate: string }> {
  const resolved = resolveLateLeave({ lastWorkDate: addDays(planned, -1), executionDate });
  if (!resolved.late)
    return { postponed: false, lastWorkDate: resolved.lastWorkDate, effectiveDate: resolved.effectiveDate };
  // 窗口起点与成员的计划日都只取 §5.0A（planned = 创建时的 L + 1）
  await assertNoRebuildRequired(tx, ctx, business, planned, executionDate);
  const previous = business.payload;
  const next = {
    ...previous,
    id: randomUUID(),
    versionNo: previous.versionNo + 1,
    previousVersionId: previous.id,
    effectiveDate: resolved.effectiveDate,
    lastWorkDate: resolved.lastWorkDate,
    commandId: ctx.commandId,
    triggerBusinessId: business.id,
  };
  const { fields, ...metadata } = next;
  const markers = await insertEmploymentRow(
    tx,
    'employment_payload_versions',
    { ...metadata, ...fields, createdAt: ctx.now.toISOString() },
    {
      ctx,
      recordId: business.id,
      origins: [
        {
          fieldCode: 'preset:lastWorkDate',
          originKind: 'system-input',
          value: resolved.lastWorkDate,
          reason: 'late-execution',
        },
      ],
    },
  );
  business.payload = { ...next, ...markers };
  await auditEmployment(
    tx,
    ctx,
    business.payload.kind === 'retirement' ? 'employment.retirement.rescheduled' : 'employment.leave.rescheduled',
    'employment-business',
    business.id,
    { effectiveDate: previous.effectiveDate, lastWorkDate: previous.lastWorkDate },
    {
      reason: 'late-execution',
      originalLastWorkDate: previous.lastWorkDate,
      originalEffectiveDate: previous.effectiveDate,
      lastWorkDate: resolved.lastWorkDate,
      effectiveDate: resolved.effectiveDate,
      executedAt: ctx.now.toISOString(),
    },
  );
  return { postponed: true, lastWorkDate: resolved.lastWorkDate, effectiveDate: resolved.effectiveDate };
}

const sorted = (ids: readonly string[]) => [...ids].sort();
const sameIds = (a: readonly string[], b: readonly string[]) => {
  const left = sorted(a);
  const right = sorted(b);
  return left.length === right.length && left.every((id, i) => id === right[i]);
};

const auditAckSetChanged = (
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  before: object,
  after: object,
) =>
  auditEmployment(
    tx,
    ctx,
    'employment.exit.ack_set_changed',
    'exit-request',
    business.id,
    before,
    after,
    undefined,
    undefined,
    { employeeId: business.employeeId },
  );

/**
 * §8 确认集合按生效用的最后工作日重算，差异只写审计（顺延 L′ 后，或创建 / 提交时超限未完整确认——DEC-626）。
 * 令牌哈希含最后工作日，顺延后必变，所以只比规范化后的完整 ID 集合。重算时仍超限与步骤 1 同口径整单拒绝，不拿截断的集合算差异（F-241）。
 * 超限单没有完整确认集合：这里只做超限校验，差异审计在步骤 1 作废之后按实际作废集合写（auditIncompleteAck）。
 */
async function reconcileConfirmedSet(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  exit: ExitRow,
  lastWorkDate: string,
) {
  const stored = (exit.pendingTransferAck ?? null) as AckRecord | null;
  const recomputed = await pendingTransferAckSet(tx, ctx, business.employeeId, lastWorkDate, business.payload.kind);
  if (recomputed?.tooMany)
    throw new AppError('CONFLICT', '在途任职申请过多，请先处理后再办理离职', {
      activationFailure: { reason: 'EXIT_APPLICATIONS_TOO_MANY', detail: { limit: VOID_LIMIT } },
    });
  if (isOverLimitAck(stored) || sameIds(stored?.ids ?? [], recomputed?.ids ?? [])) return;
  await auditAckSetChanged(tx, ctx, business, { ids: stored?.ids ?? [] }, { ids: recomputed?.ids ?? [], lastWorkDate });
}

/** DEC-626：未完整确认的单，差异审计记录全部实际作废的申请 ID（步骤 1 的作废结果，与 application_voided 台账同源）。 */
const auditIncompleteAck = (
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  voided: readonly { readonly id: string }[],
  lastWorkDate: string,
) =>
  auditAckSetChanged(
    tx,
    ctx,
    business,
    { ids: [], incomplete: true },
    { ids: voided.map((item) => item.id).sort(), lastWorkDate },
  );

/**
 * 步骤 0b：顺延后按 L′ 重验转正在途（入口已无法拦截，只能失败交 HR）；再重算 §8 确认集合。
 * 免审批直接生效（结束实习）的转正在途已在保存前确认并由步骤 1 作废，不在这里拦（DEC-593③④，见 regularizationBlocker）。
 */
async function revalidateAfterPostponement(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  exit: ExitRow,
  lastWorkDate: string,
  source: ExitActivationSource,
) {
  const blocker = await regularizationBlocker(
    tx,
    ctx,
    business.employeeId,
    lastWorkDate,
    source,
    business.payload.kind,
  );
  if (blocker)
    throw new AppError('CONFLICT', '存在审批中的转正流程，请先处理', {
      activationFailure: { reason: 'EXIT_REGULARIZATION_IN_FLIGHT', detail: { ...blocker } },
    });
  await reconcileConfirmedSet(tx, ctx, business, exit, lastWorkDate);
}

/** 步骤 3：预减时点 R 与 staff_id 不变，只追加 effective 阶段修正行记 E′（幂等：同业务 + phase + kind + target 已有则跳过）。 */
async function recordEffectiveCorrection(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  detail: Record<string, unknown>,
) {
  const confirmed = await tx
    .select()
    .from(exitEffects)
    .where(
      and(
        eq(exitEffects.tenantId, ctx.tenantId),
        eq(exitEffects.businessId, business.id),
        eq(exitEffects.phase, 'confirmed'),
        eq(exitEffects.kind, 'establishment_pre_released'),
      ),
    );
  const done = await tx
    .select({ id: exitEffects.id })
    .from(exitEffects)
    .where(
      and(
        eq(exitEffects.tenantId, ctx.tenantId),
        eq(exitEffects.businessId, business.id),
        eq(exitEffects.phase, 'effective'),
        eq(exitEffects.kind, 'establishment_pre_released'),
      ),
    )
    .limit(1);
  if (done.length || !confirmed.length) return;
  await tx.insert(exitEffects).values(
    confirmed.map((row) => ({
      tenantId: ctx.tenantId,
      businessId: business.id,
      employeeId: business.employeeId,
      phase: 'effective',
      kind: 'establishment_pre_released',
      targetType: row.targetType,
      targetId: row.targetId,
      detail: { ...(row.detail as object), ...detail, correction: true },
      commandId: ctx.commandId,
      createdAt: ctx.now,
    })),
  );
}

/** §5.8：摘下同周期排在离职之后的已落地调动；台账记原窗口（B4 撤销时按它挂回），审计提示 HR。 */
export async function detachAndRecord(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  candidates?: readonly string[],
) {
  const detached = await detachFutureTransfers(tx, ctx, business.employeeId, business.id, candidates);
  for (const item of detached) {
    await tx.insert(exitEffects).values({
      tenantId: ctx.tenantId,
      businessId: business.id,
      employeeId: business.employeeId,
      phase: 'effective',
      kind: 'future_transfer_detached',
      targetType: 'employment-record',
      targetId: item.recordId,
      detail: { window: { from: item.from, to: item.to } },
      commandId: ctx.commandId,
      createdAt: ctx.now,
    });
    await auditEmployment(
      tx,
      ctx,
      'employment.exit.future_transfer_warning',
      'exit-request',
      business.id,
      null,
      { transferId: item.recordId, window: { from: item.from, to: item.to } },
      undefined,
      undefined,
      { employeeId: business.employeeId },
    );
  }
  return detached;
}

/**
 * R-1（R2-T04 §4.3）：版本链落地后回写人事“实际退休日期” = 最终生效日 E′，并按快照 P 重派生退休类型（顺延使 L′ 变化，
 * DEC-638 A-3）。失败整单回滚（RT-R2）；实际退休日期是系统字段，只在这里（与 5a′ 的撤销）写。
 */
async function syncActualRetirementDate(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  late: { lastWorkDate: string; effectiveDate: string },
) {
  const retired = await rederiveRetireType(tx, ctx, business.id, late.lastWorkDate);
  // 审计旧值取写入前的真实人事快照（同事务、员工锁内）：再次退休（退休 → 返聘 → 再退休）时是上一次的实际退休日期
  const previous = await employeeSnapshot(tx, ctx, business.employeeId);
  const before = (previous?.actualRetirementDate as string | null | undefined) ?? null;
  await appendEmployee(tx, ctx, business.employeeId, { actualRetirementDate: late.effectiveDate }, false);
  await auditEmployment(
    tx,
    ctx,
    'retirement.actual_date.synced',
    'exit-request',
    business.id,
    { actualRetirementDate: before, ...(retired ? { retireType: retired.before } : {}) },
    {
      actualRetirementDate: late.effectiveDate,
      lastWorkDate: late.lastWorkDate,
      ...(retired ? { retireType: retired.after } : {}),
    },
    undefined,
    undefined,
    { employeeId: business.employeeId },
  );
}

/**
 * R-2（R2-T04 §8.3）：同时返聘在合同终止之后、职责转交之前生成；失败整个保存点回滚，退休不生效。
 * 返回退休扩展行（非退休为 undefined），生效事件据此带 reEmployed。
 */
async function createRehireIfPlanned(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  effectiveDate: string,
) {
  if (business.payload.kind !== 'retirement') return undefined;
  const retirement = await loadRetirementRequest(tx, ctx.tenantId, business.id);
  if (retirement?.rehirePlan) await createRetirementRehire(tx, ctx, business, retirement.rehirePlan, effectiveDate);
  return retirement;
}

async function followingTransfers(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  exit: ExitRow,
  planned: string,
  date: string,
) {
  if (business.payload.kind !== 'leave') return undefined;
  const following = await exitFollowingRecords(tx, ctx, business, exit.staffId, date);
  assertNoLaterExitRecords(following, planned, date, exit.initiatorUserId);
  return following.filter((row) => row.bizType === 'transfer').map((row) => row.docId);
}

/**
 * §5.8 摘下排在离职之后的已落地调动，随即作废（DEC-725 ③；退休只摘下，F-351）；返回摘下条数。
 * 带编回退：步骤 1 作废的在途组（inFlight）与这里作废的已落地组是同一个回退单元，合并后只回退一次、只校验最终状态
 * （F-400 r4）；退休时已落地组为空，仍回退在途组。
 */
async function detachAndVoid(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  detachable: readonly string[] | undefined,
  lastWorkDate: string,
  heads: ReadonlyMap<string, number>,
  inFlight: readonly VoidedApplication[],
) {
  const detached = await detachAndRecord(tx, ctx, business, detachable);
  const landed = await voidLandedTransfers(tx, ctx, business, detached, lastWorkDate, heads);
  await releaseVoidedEstablishment(tx, ctx, business.employeeId, [...inFlight, ...landed]);
  return detached.length;
}

/** 保存点内的步骤 0 → 8；返回最终日期。 */
async function runSteps(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  exit: ExitRow,
  source: ExitActivationSource,
  trigger: ActivationTrigger,
  heads: ReadonlyMap<string, number>,
) {
  const today = tenantLocalDate(ctx.now, ctx.timezone);
  const planned = await loadPlannedEffectiveDate(tx, ctx.tenantId, business.id, business.payload.effectiveDate);
  const ref = {
    businessId: business.id,
    employeeId: business.employeeId,
    staffId: exit.staffId,
    releaseDate: exit.preReleaseDate,
  };
  const before: TimelineSegment[] = await loadTimelineSegments(tx, ctx, business.employeeId);
  const late = await postponeLateExit(tx, ctx, business, planned, today);
  if (late.postponed) {
    await revalidateAfterPostponement(tx, ctx, business, exit, late.lastWorkDate, source);
    await assertExtendedEmploymentAvailable(tx, ctx, ref, before, planned, late.effectiveDate);
  } else if (isOverLimitAck((exit.pendingTransferAck ?? null) as AckRecord | null)) {
    // DEC-626：创建 / 提交时超限未完整确认，不论是否迟到都在作废前按当时状态重算
    await reconcileConfirmedSet(tx, ctx, business, exit, late.lastWorkDate);
  }
  // 结束实习保存到生效之间，转正申请可能已审批通过并落地：此时人已不是实习生，不能再记“实习结束”，生效失败交 HR（DEC-593①）
  if (business.payload.changeType === 'intern_end')
    await assertInternEndable(tx, ctx, business.employeeId, late.lastWorkDate);
  // DEC-507 步骤 0d：先检查同一插入位置之后的集合，再分流；失败连顺延版本一起回滚。
  const detachable = await followingTransfers(tx, ctx, business, exit, planned, late.effectiveDate);
  // 步骤 1：按离职终止配置作废在途任职申请（DEC-725，取代 DEC-496①）；失败随保存点整体回滚
  const voided = await voidInFlightApplications(tx, ctx, business, late.lastWorkDate, heads);
  if (isOverLimitAck((exit.pendingTransferAck ?? null) as AckRecord | null))
    await auditIncompleteAck(tx, ctx, business, voided, late.lastWorkDate);
  // 离职不作为向后更新 / 状态传播的来源（§5.6）；落地时的部门可用性由 materialize 对离职跳过（R-O6）
  await materializeEmploymentRecord(tx, ctx, business, { forwardUpdate: false, skipStatusPropagation: true });
  if (business.payload.kind === 'retirement') await syncActualRetirementDate(tx, ctx, business, late);
  const detached = await detachAndVoid(tx, ctx, business, detachable, late.lastWorkDate, heads, voided);
  const detail = { effectiveDate: late.effectiveDate, lastWorkDate: late.lastWorkDate, postponed: late.postponed };
  await assertNoNewEstablishmentOccupancy(
    tx,
    ctx,
    ref,
    before,
    await loadTimelineSegments(tx, ctx, business.employeeId),
    planned,
    late.effectiveDate,
  );
  await recordEffectiveCorrection(tx, ctx, business, detail);
  // 步骤 4：合同端口（生效时终止，Q-M0-100 取“生效时”，§19 B-8）；步骤 6：职责转交，子项失败只记 duty_failed
  await handleContractsOnExitEffective(tx, ctx, business, late.lastWorkDate);
  const retirement = await createRehireIfPlanned(tx, ctx, business, late.effectiveDate);
  await settleExitDuties(tx, ctx, exit, business.payload.kind, late.effectiveDate, retirement?.reEmployed === true);
  await appendEmploymentState(tx, ctx, business, 'effective');
  await auditEmployment(
    tx,
    ctx,
    business.payload.kind === 'retirement' ? 'employment.retirement.effective' : 'employment.exit.effective',
    'exit-request',
    business.id,
    { state: 'approved' },
    {
      state: 'effective',
      source,
      plannedEffectiveDate: planned,
      detachedTransfers: detached,
      voidedApplications: voided.length,
      ...detail,
    },
    undefined,
    undefined,
    { employeeId: business.employeeId },
  );
  await runExitEffectiveHooks(tx, ctx, {
    businessId: business.id,
    employeeId: business.employeeId,
    source,
    lastWorkDate: late.lastWorkDate,
    effectiveDate: late.effectiveDate,
    kind: business.payload.kind === 'retirement' ? 'retirement' : 'leave',
    reEmployed: retirement?.reEmployed === true,
  });
  // 审批落地由调用命令统一递增一次业务 revision；调度 / 重试 / 内部入口在这里递增
  if (trigger !== 'approval') await bumpEmploymentBusiness(tx, ctx, business);
  return late;
}

/**
 * 审批通过 / 直接保存后：生效日（§5.0A 计划生效日）已到则当场进入生效链，未到则什么也不做（交调度）。
 * 以 trigger = approval 记账：成功不记尝试，前序未执行返回 pending，失败 / 挂起记一次尝试；调用命令随后统一递增一次业务 revision。
 * 调用方已持员工 / 业务锁；ctx.expectedRevision 在这里改为业务当前 revision（直接保存时它是员工 revision）。
 */
export async function activateIfDue(
  tx: Tx,
  ctx: EmploymentContext,
  businessId: string,
): Promise<ExitActivationResult | null> {
  const [head] = rowsOf<{ revision: number; effectiveDate: string }>(
    await tx.execute(sql`SELECT b.revision, p.effective_date::text AS "effectiveDate"
      FROM employment_business_objects b
      JOIN LATERAL (SELECT effective_date FROM employment_payload_versions p
        WHERE p.tenant_id=b.tenant_id AND p.business_id=b.id ORDER BY p.version_no DESC LIMIT 1) p ON true
      WHERE b.tenant_id=${ctx.tenantId} AND b.id=${businessId}::uuid`),
  );
  if (!head) throw new AppError('NOT_FOUND', '任职业务不存在');
  const planned = await loadPlannedEffectiveDate(tx, ctx.tenantId, businessId, head.effectiveDate);
  if (tenantLocalDate(ctx.now, ctx.timezone) < planned) return null;
  return activateExit(tx, { ...ctx, expectedRevision: Number(head.revision) }, businessId, { trigger: 'approval' });
}

/**
 * 内部编排器入口：按 §5.2 锁序取锁后执行。0a 在保存点之外判定：前序失败 / 挂起 → 记 suspended 返回；前序只是尚未执行 →
 * 审批落地返回 pending（不记尝试），调度 / 重试 / activate 端口 409 ACTIVATION_PREDECESSOR_PENDING。
 */
export async function activateExit(
  tx: Tx,
  ctx: EmploymentContext,
  businessId: string,
  options: ExitActivationOptions,
): Promise<ExitActivationResult> {
  const [owner] = rowsOf<{ employeeId: string }>(
    await tx.execute(sql`SELECT employee_id AS "employeeId" FROM employment_business_objects
      WHERE tenant_id=${ctx.tenantId} AND id=${businessId}::uuid`),
  );
  if (!owner) throw new AppError('NOT_FOUND', '任职业务不存在');
  await lockTransferParticipants(tx, ctx, owner.employeeId);
  const business = await lockEmploymentBusiness(tx, ctx, businessId);
  // §5.2 ③：该员工其他任职业务头按 id 升序预锁（步骤 1 作废其中未办结的申请），先于 ④ 组织设置锁与 ⑥ 审批实例
  const heads = await lockOtherBusinessHeads(tx, ctx, owner.employeeId, businessId);
  // §5.2 ④ ⑤：组织 / 编制资源先于任何审批实例锁取齐，所有生效路径锁序一致
  await lockExitOrganizationResources(tx, ctx, owner.employeeId, businessId);
  const exit = await loadExitRequest(tx, ctx.tenantId, businessId);
  // 退休另要求薄扩展行存在，缺则同样 NOT_PENDING（fail-closed，R2-T04 §4.1 #1）
  if (
    !isExitKind(business.payload.kind) ||
    !exit ||
    business.state !== 'approved' ||
    (business.payload.kind === 'retirement' && !(await loadRetirementRequest(tx, ctx.tenantId, businessId)))
  )
    throw new AppError('CONFLICT', '只有审批通过、尚未生效的离职或退休可以生效', { reason: 'NOT_PENDING' });
  const source = options.source ?? exitSourceOf(exit.mode, business.payload.changeType);
  if (source === 'free_direct' && exit.mode !== 'direct')
    throw new AppError('VALIDATION_FAILED', '免审批直接生效只适用于直接离职', { reason: 'EXIT_SOURCE_INVALID' });
  const planned = await loadPlannedEffectiveDate(tx, ctx.tenantId, businessId, business.payload.effectiveDate);
  if (tenantLocalDate(ctx.now, ctx.timezone) < planned)
    throw new AppError('CONFLICT', '尚未到离职生效日期', { reason: 'EFFECTIVE_DATE_NOT_REACHED' });

  const { item, before } = await activationPredecessors(tx, ctx, business.employeeId, businessId);
  if (!item) throw new AppError('CONFLICT', '只有审批通过、尚未生效的离职可以生效', { reason: 'NOT_PENDING' });
  const bumpRevision = options.trigger !== 'approval';
  const blocking = await blockingPredecessors(tx, ctx, before, businessId);
  const blocker = unresolvedPredecessor(blocking);
  if (blocker) {
    if (item.lastOutcome !== 'suspended' || item.lastBlockedBy !== blocker.failedId)
      await recordActivationAttempt(
        tx,
        ctx,
        item,
        { outcome: 'suspended', trigger: options.trigger, reason: PREDECESSOR_FAILED, blockedBy: blocker.failedId },
        { bumpRevision },
      );
    return { outcome: 'suspended', reason: PREDECESSOR_FAILED, blockedByBusinessId: blocker.failedId };
  }
  if (blocking.length) {
    if (options.trigger !== 'approval')
      throw new AppError('CONFLICT', '前序待生效业务尚未生效', {
        reason: 'ACTIVATION_PREDECESSOR_PENDING',
        blockedByBusinessId: blocking[0]!.id,
      });
    return { outcome: 'pending', blockedByBusinessId: blocking[0]!.id };
  }

  // 保存点回滚后内存里的业务对象要还原，调用命令（审批落地）随后还会用它递增 revision
  const saved = { state: business.state, eventNo: business.eventNo, payload: business.payload };
  let late: Awaited<ReturnType<typeof runSteps>>;
  try {
    late = await tx.transaction((savepoint) =>
      runSteps(savepoint, ctx, business, exit, source, options.trigger, heads),
    );
  } catch (error) {
    const failure = activationFailureOf(error) ?? ruleRejection(error);
    if (!failure) throw error;
    Object.assign(business, saved);
    await recordActivationAttempt(
      tx,
      ctx,
      item,
      { outcome: 'failed', trigger: options.trigger, ...failure },
      { bumpRevision },
    );
    return { outcome: 'failed', reason: failure.reason, detail: failure.detail };
  }
  if (options.trigger !== 'approval')
    await recordActivationAttempt(tx, ctx, item, { outcome: 'effective', trigger: options.trigger });
  return { outcome: 'effective', ...late };
}
