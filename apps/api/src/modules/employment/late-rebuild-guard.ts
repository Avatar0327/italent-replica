import type { Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { employmentRecordVisibleTo, requireEmploymentWrite } from './context.js';
import type { RebuildActor } from './late-rebuild.js';
import type { EmploymentContext } from './types.js';

/** F-036 §6.4：只转换重建目标的拒绝。审批及落地其他权限错误仍沿用各自的语义。 */
export function rejectRebuildTarget(code: 'LINKED_RECORD_OUT_OF_SCOPE' | 'REBUILD_FIELD_WRITE_DENIED'): never {
  throw new AppError('CONFLICT', '迟到重建目标不在操作权限内', {
    activationFailure: { reason: 'RULE_REJECTED', detail: { code, affected: 1 } },
  });
}

/**
 * 重建写入一个目标（已生效记录或在途申请）前的范围与字段写权校验（DEC-178、DEC-1016）：
 * 改写前后的部门都要对操作人可见，要写的字段都要有写权；任何一项不满足整单拒绝，口径与对外措辞对所有目标一致。
 * 系统（定时任务）不受操作人范围约束。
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
  const { before, after } = departments;
  if (
    !(await employmentRecordVisibleTo(tx, scoped, target.employeeId, before, target.businessId)) ||
    (after !== before && !(await employmentRecordVisibleTo(tx, scoped, target.employeeId, after, target.businessId)))
  ) {
    rejectRebuildTarget('LINKED_RECORD_OUT_OF_SCOPE');
  }
  const payload = Object.fromEntries(fields.map((field) => [field, null]));
  try {
    if (fields.length) await requireEmploymentWrite({ ...scoped, authorize: actor.authorize }, 'update', payload);
  } catch (error) {
    if (error instanceof AppError && error.code === 'FORBIDDEN') rejectRebuildTarget('REBUILD_FIELD_WRITE_DENIED');
    throw error;
  }
}
