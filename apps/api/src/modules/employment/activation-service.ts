import { operatorRebuildActor, type LandingOptions } from './late-rebuild.js';
import { lockTransferParticipants } from './transfer-locks.js';
/**
 * 到期待生效业务的落地（R1-T08）：定时任务与 HR 重试共用同一条按序推进逻辑。
 * - DEC-108：同员工到期业务按队列顺序逐条经 activate 端口生效，每条生效后重读队列（向后更新会改写其后申请的载荷）；
 * - DEC-052：某条失败记 failed、原因并生成待办，自动生效主路径不变；
 * - DEC-112：失败（或失败未修正）的那条之后的到期业务一律挂起，记“因前序业务失败挂起”，同一前序只记一次；
 *   前序重试成功后，其后业务在同一次重试里按顺序紧接着生效；
 * - 设计 §2.5：前序因迟到区间内含某条后序而记 REBUILD_REQUIRED、且两笔没有跨对象联动依赖时，那条后序不挂起、照常
 *   判定执行（它区间为空即顺延），离开前序的区间后 HR 重试前序即成功；有依赖时仍按 DEC-112 挂起（linkage-dependency.ts）。
 *   后序对照的是本轮**全部**尚未解决的前序（失败未修正的、本轮失败的、被挂起的），不只是最近一次失败（S3-P2-01）。
 * 调用方须持员工行锁；多实例并发由员工行锁（定时任务 SKIP LOCKED）串行，状态在锁内重读，故可重复执行。
 */
import type { Tx } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { AppError } from '../../errors.js';
import { activateWithJudgement } from './activation-checks.js';
import { activateExit } from './exit-activation.js';
import { isExitKind, loadExitRequest } from './exit-gate.js';
import {
  activationPredecessors,
  failureBlockerIds,
  pendingActivations,
  PREDECESSOR_FAILED,
  REBUILD_REQUIRED,
  recordActivationAttempt,
  unresolvedPredecessor,
  type ActivationTrigger,
  type PendingActivation,
} from './activation-store.js';
import { blockingPredecessors } from './linkage-dependency.js';
import { lockEmploymentEmployee } from './record-store.js';
import { lateTerminationConcealed } from './late-termination-disclosure.js';
import { retireRehireActivationDecision } from './retire-rehire-eligibility.js';
import type { EmploymentContext } from './types.js';

export interface ActivationResult {
  readonly activated: string[];
  readonly failed: string[];
  readonly suspended: string[];
}

/** 到期按计划日；DEC-677 派生到退休次日的返聘还须等到新日期，不提前落地未来记录。 */
export async function dueQueue(tx: Tx, ctx: EmploymentContext, employeeId: string): Promise<PendingActivation[]> {
  const today = tenantLocalDate(ctx.now, ctx.timezone);
  return (await pendingActivations(tx, ctx, employeeId)).filter(
    (item) => item.plannedDate <= today && (item.kind !== 'retire_rehire' || item.effectiveDate <= today),
  );
}

async function suspendAfterPredecessorFailure(
  tx: Tx,
  ctx: EmploymentContext,
  item: PendingActivation,
  trigger: Exclude<ActivationTrigger, 'approval'>,
  unresolved: PendingActivation[],
  result: ActivationResult,
): Promise<boolean> {
  const blocker = item.reminderOnly
    ? undefined
    : unresolvedPredecessor(await blockingPredecessors(tx, ctx, unresolved, item.id));
  if (!blocker) return false;
  if (item.lastOutcome !== 'suspended' || item.lastBlockedBy !== blocker.failedId) {
    await recordActivationAttempt(tx, ctx, item, {
      outcome: 'suspended',
      trigger,
      reason: PREDECESSOR_FAILED,
      blockedBy: blocker.failedId,
    });
    result.suspended.push(item.id);
  }
  unresolved.push({ ...item, lastOutcome: 'suspended', lastBlockedBy: blocker.failedId });
  return true;
}

async function waitingRehire(
  tx: Tx,
  ctx: EmploymentContext,
  item: PendingActivation,
  trigger: ActivationTrigger,
  result: ActivationResult,
): Promise<PendingActivation | null> {
  // 同日就地改的返聘已经落地，这次到期只执行补齐项。
  if (item.materialized) return null;
  const decision = await retireRehireActivationDecision(tx, ctx, item);
  if (!decision) return null;
  // 只去重等待通知；失败只有显式重试才能再进这里，必须保留本次失败次数与审计。
  if (decision.outcome === 'failed' || item.lastOutcome !== decision.outcome || item.lastReason !== decision.reason) {
    await recordActivationAttempt(tx, ctx, item, { ...decision, trigger });
    result[decision.outcome].push(item.id);
  }
  return {
    ...item,
    lastOutcome: decision.outcome,
    lastReason: decision.reason ?? null,
    lastBlockedBy: decision.blockedBy ?? null,
  };
}

export async function activateDueBusinesses(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  trigger: Exclude<ActivationTrigger, 'approval'>,
  retryBusinessId?: string,
): Promise<ActivationResult> {
  const options: LandingOptions = {
    trigger,
    actor: trigger === 'scheduler' ? { kind: 'system' } : operatorRebuildActor(ctx),
  };
  const result: ActivationResult = { activated: [], failed: [], suspended: [] };
  let queue = await dueQueue(tx, ctx, employeeId);
  // 本轮尚未解决的前序，按队列顺序：失败未修正的、本轮失败的、被挂起的。每条后序对照全部而不只是最近一次失败，
  // 中间某笔失败不得覆盖更早的失败（S3-P2-01）。
  let unresolved: PendingActivation[] = [];
  // 一次运行里每条业务最多尝试一次：后序成功后从头重读队列时，已失败的重试目标不再重复尝试、不重复记失败。
  // 例外：重试目标因区间内记录记 REBUILD_REQUIRED 时，其 blockers 在本轮落地后再试一次（HR 一次重试即可推进两笔）。
  const attempted = new Set<string>();
  for (let index = 0; index < queue.length; index++) {
    const item = queue[index]!;
    const skipFailed = item.lastOutcome === 'failed' && (item.id !== retryBusinessId || attempted.has(item.id));
    // DEC-677：已作废依赖造成的失败不能被通用分支改记挂起，也不能自动改绑另一笔退休。
    if (item.kind === 'retire_rehire' && skipFailed) {
      unresolved.push(item);
      continue;
    }
    const waiting = await waitingRehire(tx, ctx, item, trigger, result);
    if (waiting) {
      attempted.add(item.id);
      unresolved.push(waiting);
      continue;
    }
    if (await suspendAfterPredecessorFailure(tx, ctx, item, trigger, unresolved, result)) continue;
    // 失败的业务只由 HR 修正后重试（DEC-052），定时任务不自动重试，失败次数不随每次运行增加。
    if (skipFailed) {
      if (!item.reminderOnly) unresolved.push(item);
      continue;
    }
    // 走过离职门禁的离职 / 退休（有扩展行）；可信造数（无扩展行）保持其他业务的 activate 端口行为
    if (isExitKind(item.kind) && (await loadExitRequest(tx, ctx.tenantId, item.id))) {
      // 离职只经 activateExit 单一编排器：它自己记生效尝试（生效 / 失败 / 挂起），这里只汇总结果
      const outcome = await activateExit(tx, { ...ctx, expectedRevision: item.revision }, item.id, options);
      if (outcome.outcome === 'effective') {
        result.activated.push(item.id);
        queue = await dueQueue(tx, ctx, employeeId);
        unresolved = [];
        index = -1;
        continue;
      }
      if (outcome.outcome === 'failed') {
        result.failed.push(item.id);
        if (item.id !== retryBusinessId || outcome.reason !== REBUILD_REQUIRED) attempted.add(item.id);
        unresolved.push(failedItem(item, outcome.reason, outcome.detail));
      } else if (outcome.outcome === 'suspended') {
        result.suspended.push(item.id);
        unresolved.push({ ...item, lastOutcome: 'suspended', lastBlockedBy: outcome.blockedByBusinessId });
      }
      continue;
    }
    const failure = await activateWithJudgement(tx, ctx, item, options);
    if (failure) {
      await recordActivationAttempt(tx, ctx, item, { outcome: 'failed', trigger, ...failure });
      result.failed.push(item.id);
      if (item.id !== retryBusinessId || failure.reason !== REBUILD_REQUIRED) attempted.add(item.id);
      // 队列项是失败前读出的：带上本次失败原因与 blockers，后序才能按设计 §2.5 判断是否豁免。
      if (!item.reminderOnly) unresolved.push(failedItem(item, failure.reason, failure.detail));
      continue;
    }
    await recordActivationAttempt(tx, ctx, item, { outcome: 'effective', trigger });
    // 无联动直接业务不再报告为新生效；迟到落地的向后更新可能改写其后申请，只刷新后序队列项（不重置遍历）。
    if (item.reminderOnly) {
      queue = await refreshQueueAfter(tx, ctx, employeeId, queue, index);
      continue;
    }
    result.activated.push(item.id);
    // 已生效的这条离开队列；其后申请的 revision / 载荷可能被向后更新改写，从头重读。
    queue = await dueQueue(tx, ctx, employeeId);
    unresolved = [];
    index = -1;
  }
  return result;
}

function failedItem(item: PendingActivation, reason: string, detail: Parameters<typeof failureBlockerIds>[0]) {
  return { ...item, lastOutcome: 'failed' as const, lastReason: reason, lastBlockerIds: failureBlockerIds(detail) };
}

async function refreshQueueAfter(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  queue: readonly PendingActivation[],
  index: number,
) {
  const fresh = new Map((await dueQueue(tx, ctx, employeeId)).map((entry) => [entry.id, entry]));
  return queue.map((entry, position) => (position <= index ? entry : (fresh.get(entry.id) ?? entry)));
}

/**
 * HR 重试（DEC-052 / DEC-112）：只适用于已到期、生效失败或被挂起的申请，且前面没有失败未修正的业务；
 * 调动按 DEC-186 改为实际执行日，并让其后到期的业务依次生效。expectedRevision 由 lockEmploymentBusiness 在状态迁移时校验。
 */
const notPending = () =>
  new AppError('CONFLICT', '只有审批通过、尚未生效的申请可以重试生效', { reason: 'NOT_PENDING' });

export async function retryActivation(tx: Tx, ctx: EmploymentContext, businessId: string, employeeId: string) {
  await lockTransferParticipants(tx, ctx, employeeId);
  await lockEmploymentEmployee(tx, ctx, employeeId);
  const { item, before } = await activationPredecessors(tx, ctx, employeeId, businessId);
  if (!item) throw notPending();
  if (item.revision !== ctx.expectedRevision)
    throw new AppError('REVISION_CONFLICT', '任职数据已变更，请刷新后显式重提', {
      expected: ctx.expectedRevision,
      actual: item.revision,
    });
  if (item.lastOutcome !== 'failed' && item.lastOutcome !== 'suspended' && item.lastOutcome !== 'replanned')
    throw new AppError('CONFLICT', '该申请没有生效失败或挂起，等待定时生效', { reason: 'NOT_FAILED' });
  if (item.plannedDate > tenantLocalDate(ctx.now, ctx.timezone))
    throw new AppError('CONFLICT', '尚未到任职生效日期', { reason: 'EFFECTIVE_DATE_NOT_REACHED' });
  const rehireDecision = item.materialized ? null : await retireRehireActivationDecision(tx, ctx, item);
  const blocker =
    item.reminderOnly || rehireDecision
      ? undefined
      : unresolvedPredecessor(await blockingPredecessors(tx, ctx, before, item.id));
  if (blocker)
    throw new AppError('CONFLICT', '前序业务生效失败，请先处理前序业务', {
      reason: PREDECESSOR_FAILED,
      blockedByBusinessId: blocker.failedId,
    });
  const result = await activateDueBusinesses(tx, ctx, employeeId, 'retry', businessId);
  // 对离职无权的发起人：仍被挡住时回执与无可重试项相同（DEC-1194）；有权者照常见具体原因（DEC-1143②）。
  if (await lateTerminationConcealed(tx, ctx, businessId)) throw notPending();
  return result;
}
