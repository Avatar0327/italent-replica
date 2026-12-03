import {
  and,
  eq,
  ne,
  onboardingIntegrationAssignees as assignees,
  onboardingIntegrationTasks as tasks,
  type Tx,
} from '@italent/db';
import { PROBATION_ASSESSMENT_OBJECT, tenantLocalDate } from '@italent/domain';
import { AppError } from '../../errors.js';
import { requireAssessmentWrite } from '../employment/assessment-access.js';
import { launchAssessment } from '../employment/assessment.js';
import { loadAssessment } from '../employment/assessment-store.js';
import { requireEmployeeInScope } from '../employment/context.js';
import { lockEmploymentEmployee } from '../employment/record-store.js';
import type { BusinessContext } from '../job/context.js';
import { authorizeInTransaction, resolveModuleScopeInTransaction } from '../permission/module-access.js';
import type { IntegrationPlanRow, IntegrationTaskRow } from './integration-assignee.js';
import { checkIntegrationPoolAction } from './integration-pool-input.js';
import type { MyIntegrationAccess } from './integration-task-access.js';
import { integrationConflict } from './integration-commands-access.js';

export async function requireIntegrationAssessment(
  tx: Tx,
  deps: MyIntegrationAccess,
  ctx: BusinessContext,
  plan: IntegrationPlanRow,
  task: IntegrationTaskRow,
) {
  const action = checkIntegrationPoolAction('probation_assessment', {
    type: 'assessment',
    assessmentType: task.action?.assessmentType,
    name: task.action?.assessmentName,
  });
  if (action.type !== 'assessment') throw new AppError('CONFLICT', '融入考核动作不合法');
  const payload = {
    assessmentType: action.assessmentType,
    assessmentName: action.name,
    assessmentDate: tenantLocalDate(ctx.now, ctx.timezone),
  };
  const scoped = {
    ...ctx,
    objectCode: PROBATION_ASSESSMENT_OBJECT,
    authorize: authorizeInTransaction(deps.authorize, tx),
    scope: await resolveModuleScopeInTransaction(deps, ctx, tx, PROBATION_ASSESSMENT_OBJECT),
  };
  await requireAssessmentWrite(tx, scoped, 'create', payload);
  await requireEmployeeInScope(tx, scoped, plan.employeeId);
  return { scoped, payload };
}

export async function startIntegrationAssessment(
  tx: Tx,
  deps: MyIntegrationAccess,
  ctx: BusinessContext,
  plan: IntegrationPlanRow,
  task: IntegrationTaskRow,
  values: Record<string, unknown>,
) {
  if (Object.keys(values).length) throw new AppError('VALIDATION_FAILED', '融入考核入口不接收表单值');
  const { scoped, payload } = await requireIntegrationAssessment(tx, deps, ctx, plan, task);
  const { tenantId } = ctx;
  const employee = await lockEmploymentEmployee(tx, ctx, plan.employeeId);
  if (task.assessmentId) {
    const previous = await loadAssessment(tx, tenantId, task.assessmentId);
    // 驳回可在原单重提，已通过由持久回执收口。终态失败才可创建新代。
    if (!['cancelled', 'disapproved'].includes(previous.status))
      throw integrationConflict('INTEGRATION_ASSESSMENT_EXISTS', '请在原考核上办理或等待回执');
  }
  const assessment = await launchAssessment(tx, scoped, {
    ...payload,
    employeeId: employee.id,
    initiation: 'manual',
    revision: employee.revision,
  });
  const revision = task.revision + 1;
  await tx
    .update(tasks)
    .set({ assessmentId: assessment.id, assessmentReceiptAt: null, revision, updatedAt: ctx.now })
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, task.id)));
  return { id: task.id, revision, status: 'processing' as const };
}

/** 已完成任务退出待办；保留实际办理人的关系以支持按当前权限重读办理回执。 */
export async function closeIntegrationTodos(tx: Tx, tenantId: string, taskId: string, actor: string) {
  await tx
    .update(assignees)
    .set({ active: false })
    .where(and(eq(assignees.tenantId, tenantId), eq(assignees.taskId, taskId), ne(assignees.userId, actor)));
}
