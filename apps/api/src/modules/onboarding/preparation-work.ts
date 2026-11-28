/**
 * 准备事项办理（R2-T01 §6.1；16a-3b）：本人完成待办、按映射回写、撤销其他办理人。
 * 锁序：员工 → 业务头 → 阶段 → 任务（与发起、改期同序）。回写与完成同一事务，任一失败整体回滚。
 */
import { and, eq, onboardingPreparationTasks as tasks, sql, type Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { assignEmployeeCode, assignEntryEmail } from '../employment/entry-writeback.js';
import { entryCaseContext } from '../employment/entry-case.js';
import { entryLifecyclePort } from '../employment/onboarding-entry-port.js';
import { isPendingEntryRecord, lockPendingEntry } from '../employment/employee-status.js';
import { loadEmploymentRecord, rowsOf } from '../employment/read-model.js';
import { lockEmploymentEmployee } from '../employment/record-store.js';
import type { EmploymentContext } from '../employment/types.js';
import {
  auditPreparationTask,
  matchesPreparationRule,
  preparationDay,
  preparationFacts,
  type PreparationTask,
} from './preparation-launch-state.js';
import { notifyPreparation, openAssignees } from './preparation-notify.js';

const MAX_VALUE = 500;
const conflict = (reason: string, message: string) => new AppError('CONFLICT', message, { reason });

/** 表单值校验：键必须在表单字段内，必填非空；邮箱字段由系统分配，不接受也不要求提交。 */
export function validatePreparationValues(form: PreparationTask['formSnapshot'], values: Record<string, string>) {
  const known = new Map(form.fields.map((field) => [field.code, field]));
  for (const [code, value] of Object.entries(values)) {
    if (!known.has(code) || value.length > MAX_VALUE || value.includes('\0'))
      throw new AppError('VALIDATION_FAILED', '办理表单包含未知字段或内容不合法', {
        reason: 'PREPARATION_VALUES_INVALID',
      });
  }
  for (const field of form.fields) {
    // 工号映射字段即使配置为非必填，提交时也必须给出有效编号（U11）：留空不能进入回写，否则会清空主档工号或 500。
    const needed = field.required || field.writeback === 'employee.code';
    if (needed && field.writeback !== 'employee.workEmail' && !values[field.code]?.trim())
      throw new AppError('VALIDATION_FAILED', `${field.label}必填`, { reason: 'PREPARATION_VALUES_INVALID' });
  }
}

interface Located {
  readonly caseId: string;
  readonly caseRevision: number;
  readonly employeeId: string;
  readonly businessId: string;
  readonly businessRevision: number;
}

/** 只认本人曾被委托过的任务；没有委托关系一律按不存在，不泄露他人任务。 */
async function locate(tx: Tx, ctx: EmploymentContext, taskId: string): Promise<Located> {
  const [row] = rowsOf<Located>(
    await tx.execute(sql`
    SELECT c.id AS "caseId", c.revision AS "caseRevision", c.employee_id AS "employeeId",
      b.id AS "businessId", b.revision AS "businessRevision"
    FROM onboarding_preparation_assignees a
    JOIN onboarding_preparation_tasks t ON t.tenant_id=a.tenant_id AND t.id=a.task_id
    JOIN onboarding_entry_cases c ON c.tenant_id=t.tenant_id AND c.id=t.case_id
    JOIN employment_business_objects b ON b.tenant_id=c.tenant_id AND b.id=c.current_business_id
    WHERE a.tenant_id=${ctx.tenantId} AND a.task_id=${taskId}::uuid AND a.user_id=${ctx.userId}::uuid
  `),
  );
  if (!row) throw new AppError('NOT_FOUND', '待办不存在');
  return row;
}

const lockTask = async (tx: Tx, tenantId: string, taskId: string) =>
  (
    await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)))
      .for('update')
  )[0];

async function writeBack(
  tx: Tx,
  ctx: EmploymentContext,
  task: PreparationTask,
  businessId: string,
  values: Record<string, string>,
) {
  const result: Record<string, string> = { ...values };
  for (const field of task.formSnapshot.fields) {
    if (field.writeback === 'employee.workEmail') {
      delete result[field.code];
      const outcome = await assignEntryEmail(tx, ctx, businessId);
      if (outcome.status === 'failed') throw conflict(`EMAIL_${outcome.reason}`, '公司邮箱生成失败，待办保持');
      if (outcome.status !== 'skipped') result[field.code] = outcome.email;
    } else if (field.writeback === 'employee.code') {
      await assignEmployeeCode(tx, ctx, businessId, values[field.code]!.trim());
      result[field.code] = values[field.code]!.trim();
    }
  }
  return result;
}

/** 客户端读到待办时的版本（§9.1）：任务版本、所属入职业务标识与版本；办理时逐项比对，不由服务端现读代替。 */
export interface PreparationVersions {
  readonly taskRevision: number;
  readonly businessId: string;
  readonly businessRevision: number;
}

/** 完成本人待办。任务版本与入职业务标识 / 版本必须与客户端所读一致，否则 409，由客户端刷新后重提。 */
export async function completePreparation(
  tx: Tx,
  ctx: EmploymentContext,
  taskId: string,
  values: Record<string, string>,
  versions: PreparationVersions,
) {
  const at = await locate(tx, ctx, taskId);
  await lockEmploymentEmployee(tx, ctx, at.employeeId);
  const bizCtx = { ...ctx, expectedRevision: at.businessRevision };
  await lockPendingEntry(tx, bizCtx, at.businessId);
  // 业务头已锁：此处的版本是权威值，比对客户端所读的入职业务
  if (at.businessId !== versions.businessId || at.businessRevision !== versions.businessRevision)
    throw new AppError('REVISION_CONFLICT', '入职业务已变化，请刷新后重提', { reason: 'BUSINESS_REVISION_CONFLICT' });
  const stage = await entryLifecyclePort().lockForWrite(tx, entryCaseContext(ctx), at, ['pending']);
  const locked = await lockTask(tx, ctx.tenantId, taskId);
  const mine = (await openAssignees(tx, ctx.tenantId, taskId)).includes(ctx.userId);
  if (!locked || locked.status !== 'open' || !mine || locked.caseRevision !== stage.revision)
    throw conflict('PREPARATION_NOT_OPEN', '待办已被他人办理、撤销或已失效');
  if (locked.revision !== versions.taskRevision) throw new AppError('REVISION_CONFLICT', '待办已变化，请刷新后重提');
  // 办理锁内复核匹配事实（部门等）：别处已改到规则范围外的待办不能再办，旧受托人也不例外（P2-1）
  const actor = entryCaseContext(ctx);
  const record = await loadEmploymentRecord(tx, ctx.tenantId, at.businessId, preparationDay(actor));
  if (
    !record ||
    !isPendingEntryRecord(record) ||
    !matchesPreparationRule(locked.ruleSnapshot, await preparationFacts(tx, actor, record))
  )
    throw conflict('PREPARATION_SCOPE_CHANGED', '待办所属范围已变化，已不再需要办理');
  validatePreparationValues(locked.formSnapshot, values);
  const result = await writeBack(tx, bizCtx, locked, at.businessId, values);
  // 回写可能经任职编辑推进阶段并重排本任务；以锁内最新行为准，不再open就回滚。
  const task = await lockTask(tx, ctx.tenantId, taskId);
  if (!task || task.status !== 'open') throw conflict('PREPARATION_NOT_OPEN', '待办已被回写联动关闭');
  const others = (await openAssignees(tx, ctx.tenantId, taskId)).filter((id) => id !== ctx.userId);
  const [done] = await tx
    .update(tasks)
    .set({
      status: 'completed',
      revision: task.revision + 1,
      result,
      completedBy: ctx.userId,
      completedAt: ctx.now,
      nextRemindOn: null,
      updatedBy: ctx.userId,
      updatedAt: ctx.now,
    })
    .where(and(eq(tasks.tenantId, ctx.tenantId), eq(tasks.id, taskId)))
    .returning();
  await tx.execute(sql`UPDATE onboarding_preparation_assignees
    SET status=CASE WHEN user_id=${ctx.userId}::uuid THEN 'completed' ELSE 'revoked' END,
      ended_at=${ctx.now.toISOString()}::timestamptz
    WHERE tenant_id=${ctx.tenantId} AND task_id=${taskId}::uuid AND status='open'`);
  await auditPreparationTask(tx, ctx, task, done!, 'complete', [...others, ctx.userId].sort(), [ctx.userId]);
  for (const userId of others)
    await notifyPreparation(tx, ctx, {
      taskId,
      userId,
      kind: 'message',
      period: 'completed',
      templateCode: 'onboarding_preparation_revoked',
      payload: { name: task.formSnapshot.name },
    });
  return { id: done!.id, revision: done!.revision, status: done!.status };
}
