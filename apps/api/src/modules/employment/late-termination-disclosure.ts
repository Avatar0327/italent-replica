/**
 * F-036 §6.9 / DEC-1016 / DEC-1147 / DEC-1164：迟到调动被已生效的离职挡住时，失败原因的读者裁剪。
 * 内部仍记 LATE_AFTER_TERMINATION（零任职写入、HR 重试照常），失败记录里带着离职业务与所在部门；
 * 对外只有对该离职记录有权（按读取人当前数据范围可见）的读者看到具体原因，其余读者见通用结果。
 * 引用该离职的字段只留在失败记录里，任何响应都不返回。
 */
import { isUuid, sql, type Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { employmentRecordVisibleTo } from './context.js';
import { rowsOf } from './record-store.js';
import type { EmploymentContext } from './types.js';

export const LATE_AFTER_TERMINATION_REASON = 'LATE_AFTER_TERMINATION';
/** 受限读者见到的通用失败原因：与其他规则拒绝同一码，不含离职的任何信息。 */
export const GENERIC_ACTIVATION_REASON = 'RULE_REJECTED';
export const retryNotPending = () =>
  new AppError('CONFLICT', '只有审批通过、尚未生效的申请可以重试生效', { reason: 'NOT_PENDING' });

/** 写进失败记录的离职引用（仅内部使用，用于判读者是否有权）。 */
export interface TerminationRef {
  readonly terminationId: string;
  readonly terminationDepartmentId: string | null;
}

interface AttemptTermination {
  readonly employeeId: string;
  readonly id: string;
  readonly departmentId: string | null;
}

/** 业务投影和重试回执均按生成时的失败序号定位离职；后续尝试不能换掉引用。 */
export async function lateTerminationDisclosed(
  tx: Tx,
  ctx: EmploymentContext,
  businessId: string,
  failureCount: unknown,
): Promise<boolean> {
  if (
    !isUuid(businessId) ||
    typeof failureCount !== 'number' ||
    !Number.isSafeInteger(failureCount) ||
    failureCount < 1
  )
    return false;
  const [attempt] = rowsOf<AttemptTermination>(
    await tx.execute(sql`WITH attempt AS (
      SELECT employee_id, reason, detail FROM employment_activation_attempts
      WHERE tenant_id=${ctx.tenantId} AND business_id=${businessId}::uuid AND outcome='failed'
      ORDER BY attempt_no LIMIT 1 OFFSET ${failureCount - 1}
    )
    SELECT r.employee_id AS "employeeId", r.id, r.department_id AS "departmentId"
      FROM attempt a
      JOIN employment_records r ON r.tenant_id=${ctx.tenantId} AND r.employee_id=a.employee_id
        AND r.id::text=a.detail->>'terminationId' AND r.kind IN ('leave', 'retirement')
      WHERE a.reason=${LATE_AFTER_TERMINATION_REASON}`),
  );
  return !!attempt && employmentRecordVisibleTo(tx, ctx, attempt.employeeId, attempt.departmentId, attempt.id);
}

export interface RetryReceipt {
  readonly id?: unknown;
  readonly activation?: { readonly failureReason?: unknown; readonly failureCount?: unknown };
}

/** DEC-1194：首次回执、命令重放与本人结果摘要共用同一个 409 拒绝。 */
export async function assertRetryReceiptVisible(tx: Tx, ctx: EmploymentContext, body: unknown) {
  const receipt = body as RetryReceipt | null;
  if (receipt?.activation?.failureReason !== LATE_AFTER_TERMINATION_REASON) return;
  if (
    typeof receipt.id !== 'string' ||
    !(await lateTerminationDisclosed(tx, ctx, receipt.id, receipt.activation.failureCount))
  )
    throw retryNotPending();
}
