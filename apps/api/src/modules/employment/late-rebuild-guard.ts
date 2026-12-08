import type { Tx } from '@italent/db';
import { pairBreaksAt, type PairCandidate } from '@italent/domain';
import { AppError } from '../../errors.js';
import { loadJobObject } from '../job/read-model.js';
import { employmentRecordVisibleTo, requireEmploymentWrite } from './context.js';
import type { RebuildActor } from './late-rebuild.js';
import { REBUILD_REQUIRED } from './late-transfer.js';
import type { EmploymentContext } from './types.js';

/** F-036 §6.4：只转换重建目标的拒绝。审批及落地其他权限错误仍沿用各自的语义。 */
export function rejectRebuildTarget(code: 'LINKED_RECORD_OUT_OF_SCOPE' | 'REBUILD_FIELD_WRITE_DENIED'): never {
  throw new AppError('CONFLICT', '迟到重建目标不在操作权限内', {
    activationFailure: { reason: 'RULE_REJECTED', detail: { code, affected: 1 } },
  });
}

/**
 * 改写前后的部门对操作人是否都可见（DEC-178、DEC-1016）。系统（定时任务）不受操作人范围约束。
 * 在途草稿的“范围外”也按这一判定：受限操作人跳过它而不是整单拒绝（DEC-1158）。
 */
export async function rebuildTargetVisible(
  tx: Tx,
  ctx: EmploymentContext,
  actor: RebuildActor,
  target: { readonly employeeId: string; readonly businessId: string },
  departments: { readonly before: string | null; readonly after: string | null },
) {
  if (actor.kind === 'system') return true;
  const scoped = { ...ctx, scope: actor.scope };
  const { before, after } = departments;
  return (
    (await employmentRecordVisibleTo(tx, scoped, target.employeeId, before, target.businessId)) &&
    (after === before || (await employmentRecordVisibleTo(tx, scoped, target.employeeId, after, target.businessId)))
  );
}

/**
 * 重建写入一个目标（已生效记录）前的范围与字段写权校验（DEC-178、DEC-1016）：
 * 改写前后的部门都要对操作人可见，要写的字段都要有写权；任何一项不满足整单拒绝，口径与对外措辞对所有目标一致。
 * 在途草稿不走“范围外整单拒绝”：受限操作人对范围外的命中草稿跳过（DEC-1158），只有缺字段写权才拒绝。
 */
export async function requireRebuildScope(
  tx: Tx,
  ctx: EmploymentContext,
  actor: RebuildActor,
  target: { readonly employeeId: string; readonly businessId: string },
  departments: { readonly before: string | null; readonly after: string | null },
  fields: readonly string[],
) {
  if (actor.kind === 'system') return;
  const scoped = { ...ctx, scope: actor.scope };
  if (!(await rebuildTargetVisible(tx, ctx, actor, target, departments)))
    rejectRebuildTarget('LINKED_RECORD_OUT_OF_SCOPE');
  const payload = Object.fromEntries(fields.map((field) => [field, null]));
  try {
    if (fields.length) await requireEmploymentWrite({ ...scoped, authorize: actor.authorize }, 'update', payload);
  } catch (error) {
    if (error instanceof AppError && error.code === 'FORBIDDEN') rejectRebuildTarget('REBUILD_FIELD_WRITE_DENIED');
    throw error;
  }
}

/** 需重建的回执：`activationFailure.reason = REBUILD_REQUIRED`，与迟到落地门禁的口径一致。 */
export const rebuildRequired = (message: string, detail: Record<string, unknown>) =>
  new AppError('CONFLICT', message, {
    reason: REBUILD_REQUIRED,
    activationFailure: { reason: REBUILD_REQUIRED, detail },
  });

export const PAIR_BROKEN_HINT = '迟到调动会让后序记录的部门与职位在生效日不成对，请由 HR 人工重建这笔调动';

export interface PairTarget extends PairCandidate {
  readonly businessId: string;
  readonly effectiveDate: string;
}

/** 失败明细里记下的不成对目标：公开入口按读者当前的目标权限决定是否展示成对原因（F-640 第 2 轮 P2-6，DEC-1147）。 */
export interface PairBrokenTarget {
  readonly employeeId: string;
  readonly businessId: string;
  readonly departmentIds: readonly (string | null | undefined)[];
}

/**
 * 部门 / 职位成对判定（DEC-1146）：在目标授权之后调用，范围外与没有字段写权的候选已经先被拒绝，不进入判定，
 * 受限角色看到的回执与“没有这条候选”相同（DEC-1016、DEC-1147）。任一候选不成对整个 L 记 `REBUILD_REQUIRED`，零写入。
 */
export async function requirePairsIntact(
  tx: Tx,
  ctx: Pick<EmploymentContext, 'tenantId'>,
  employeeId: string,
  targets: readonly PairTarget[],
  detail: { readonly plannedEffectiveDate: string; readonly executionDate: string },
) {
  for (const target of targets) {
    if (!target.positionId || !target.replaced.has('preset:departmentId')) continue;
    const position = await loadJobObject(tx, ctx.tenantId, 'positions', target.positionId, target.effectiveDate);
    const orgId = typeof position?.orgId === 'string' ? position.orgId : undefined;
    if (!pairBreaksAt(target, orgId)) continue;
    const broken: PairBrokenTarget = {
      employeeId,
      businessId: target.businessId,
      departmentIds: [target.beforeDepartmentId, target.afterDepartmentId],
    };
    throw rebuildRequired('迟到执行需重建，待 HR 处理', {
      ...detail,
      pairBroken: true,
      hint: PAIR_BROKEN_HINT,
      pairTarget: broken,
    });
  }
}
