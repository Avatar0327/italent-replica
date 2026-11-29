/**
 * 准备办理回写的受信端口（R2-T01 §6.1、U11；16a-3b）：邮箱持久分配、员工主档工号。
 * 调用方已在同一事务内持员工锁、业务头锁和阶段锁；这里只在锁内做校验与写入，冲突整体回滚。
 */
import { sql, type Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { appendEmployee } from '../personnel/employee-write.js';
import { generateEntryEmailFor } from './entry-email.js';
import { lockPendingEntry } from './employee-status.js';
import { editEmploymentRecord } from './record-edit.js';
import { rowsOf } from './read-model.js';
import type { EmploymentContext } from './types.js';

export type EntryEmailOutcome =
  | { readonly status: 'assigned' | 'kept'; readonly email: string }
  | { readonly status: 'skipped'; readonly reason: string }
  | { readonly status: 'failed'; readonly reason: string };

async function currentWorkEmail(tx: Tx, tenantId: string, employeeId: string) {
  const [row] = rowsOf<{ workEmail: string | null }>(
    await tx.execute(sql`SELECT work_email AS "workEmail" FROM personnel_employee_versions
      WHERE tenant_id=${tenantId} AND employee_id=${employeeId}::uuid ORDER BY revision DESC LIMIT 1`),
  );
  return row?.workEmail ?? null;
}

/**
 * 生成并保存公司邮箱。已有工作邮箱不重复取号；重聘、实习转正由生成算法跳过；
 * 首规则失败不回退（EN-R12），返回 failed 由调用方保持待办。
 */
export async function assignEntryEmail(tx: Tx, ctx: EmploymentContext, recordId: string): Promise<EntryEmailOutcome> {
  const { record } = await lockPendingEntry(tx, ctx, recordId);
  const existing = await currentWorkEmail(tx, ctx.tenantId, record.employeeId);
  if (existing) return { status: 'kept', email: existing };
  const generated = await generateEntryEmailFor(tx, ctx, recordId, { lockDomain: true });
  if (generated.status === 'generated') {
    await appendEmployee(tx, ctx, record.employeeId, { workEmail: generated.email }, false);
    return { status: 'assigned', email: generated.email };
  }
  if (generated.status === 'skipped') return { status: 'skipped', reason: generated.reason };
  return { status: 'failed', reason: generated.status === 'failed' ? generated.reason : 'EMAIL_RULE_NOT_MATCHED' };
}

/** U11：只有 Offer 同步生成的临时工号可以被替换。 */
const TEMPORARY_CODE = /^OFR-/i;
const conflict = (reason: string, message: string) => new AppError('CONFLICT', message, { reason });

function isUniqueViolation(error: unknown) {
  const code = (error as { code?: string; cause?: { code?: string } }).cause?.code ?? (error as { code?: string }).code;
  return code === '23505';
}

/**
 * 写员工主档工号并同步待入职任职的工号快照。沿用租户内 lower(code) 唯一索引；
 * 重复在预检与唯一冲突两处都报 409，任务保持待办，原编号不动。
 */
export async function assignEmployeeCode(tx: Tx, ctx: EmploymentContext, recordId: string, code: string) {
  const { record } = await lockPendingEntry(tx, ctx, recordId);
  const [employee] = rowsOf<{ code: string | null }>(
    await tx.execute(sql`SELECT code FROM employment_employees
      WHERE tenant_id=${ctx.tenantId} AND id=${record.employeeId}::uuid FOR NO KEY UPDATE`),
  );
  if (!employee) throw new AppError('NOT_FOUND', '员工不存在');
  if (employee.code?.toLowerCase() === code.toLowerCase()) return;
  if (employee.code && !TEMPORARY_CODE.test(employee.code))
    throw conflict('EMPLOYEE_CODE_NOT_REPLACEABLE', '员工已有正式工号，不能由准备事项覆盖');
  const [taken] = rowsOf(
    await tx.execute(sql`SELECT 1 FROM employment_employees WHERE tenant_id=${ctx.tenantId}
      AND lower(code)=lower(${code}) AND id<>${record.employeeId}::uuid LIMIT 1`),
  );
  if (taken) throw conflict('EMPLOYEE_CODE_DUPLICATE', '工号已被占用');
  try {
    await tx.transaction((nested) =>
      nested.execute(sql`UPDATE employment_employees SET code=${code}, revision=revision+1
        WHERE tenant_id=${ctx.tenantId} AND id=${record.employeeId}::uuid`),
    );
  } catch (error) {
    if (isUniqueViolation(error)) throw conflict('EMPLOYEE_CODE_DUPLICATE', '工号已被占用');
    throw error;
  }
  await editEmploymentRecord(tx, ctx, recordId, { fields: { jobNumber: code } }, 'api', { forwardUpdate: false });
}
