/**
 * F-036 §6.9 / DEC-1016 / DEC-1147 / DEC-1164：迟到调动被已生效的离职挡住时，失败原因的读者裁剪。
 * 内部仍记 LATE_AFTER_TERMINATION（零任职写入、HR 重试照常），失败记录里带着离职业务与所在部门；
 * 对外只有对该离职记录有权（按读取人当前数据范围可见）的读者看到具体原因，其余读者见通用结果。
 * 引用该离职的字段只留在失败记录里，任何响应都不返回。
 */
import { sql, type Tx } from '@italent/db';
import { employmentRecordVisibleTo } from './context.js';
import { rowsOf } from './record-store.js';
import type { EmploymentContext } from './types.js';

export const LATE_AFTER_TERMINATION_REASON = 'LATE_AFTER_TERMINATION';
/** 受限读者见到的通用失败原因：与其他规则拒绝同一码，不含离职的任何信息。 */
export const GENERIC_ACTIVATION_REASON = 'RULE_REJECTED';

/** 写进失败记录的离职引用（仅内部使用，用于判读者是否有权）。 */
export interface TerminationRef {
  readonly terminationId: string;
  readonly terminationDepartmentId: string | null;
}

/** 该业务最近一次 LATE_AFTER_TERMINATION 失败所指的离职：读者对它有权才见具体原因。 */
export async function lateTerminationDisclosed(tx: Tx, ctx: EmploymentContext, businessId: string): Promise<boolean> {
  const [attempt] = rowsOf<{ employeeId: string; detail: Partial<TerminationRef> }>(
    await tx.execute(sql`SELECT employee_id AS "employeeId", detail FROM employment_activation_attempts
      WHERE tenant_id=${ctx.tenantId} AND business_id=${businessId}::uuid AND outcome='failed'
        AND reason=${LATE_AFTER_TERMINATION_REASON} ORDER BY attempt_no DESC LIMIT 1`),
  );
  const { terminationId, terminationDepartmentId } = attempt?.detail ?? {};
  if (!attempt || !terminationId) return false;
  return employmentRecordVisibleTo(tx, ctx, attempt.employeeId, terminationDepartmentId ?? null, terminationId);
}

/**
 * review r3 P2-1 / DEC-1194：本次重试仍被离职挡住、而发起人对该离职无权时，重试回执须与“已生效、无可重试项”
 * 逐字相同，否则受限者能从 200 / 409 分出有没有一条自己看不到的离职。调用方据此抛同一 NOT_PENDING，整笔回滚。
 */
export async function lateTerminationConcealed(tx: Tx, ctx: EmploymentContext, businessId: string): Promise<boolean> {
  const [latest] = rowsOf<{ outcome: string; reason: string | null }>(
    await tx.execute(sql`SELECT outcome, reason FROM employment_activation_attempts
      WHERE tenant_id=${ctx.tenantId} AND business_id=${businessId}::uuid ORDER BY attempt_no DESC LIMIT 1`),
  );
  if (latest?.outcome !== 'failed' || latest.reason !== LATE_AFTER_TERMINATION_REASON) return false;
  return !(await lateTerminationDisclosed(tx, ctx, businessId));
}
