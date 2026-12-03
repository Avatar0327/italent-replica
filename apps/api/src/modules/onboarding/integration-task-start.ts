import {
  and,
  eq,
  onboardingIntegrationAssignees as assignees,
  onboardingIntegrationTasks as tasks,
  type Tx,
} from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { recordAudit } from '../../audit/record.js';
import { auditActor } from '../../system-actor.js';
import { notifyMessage } from '../approval/notifications.js';
import type { BusinessContext } from '../job/context.js';
import {
  isMentorAssignee,
  MENTOR_UNAVAILABLE,
  resolveIntegrationAssignees,
  type IntegrationPlanRow,
  type IntegrationTaskRow,
} from './integration-assignee.js';
import type { SchemeView } from './integration-schemes-read.js';
import { lockIntegrationTask } from './integration-task-lock.js';

export const INTEGRATION_PLAN_AUDIT = 'onboarding-integration-plan';

export function mentorFailures(plan: IntegrationPlanRow) {
  const { stages } = plan.snapshot as unknown as SchemeView;
  return stages.flatMap(({ tasks }) =>
    tasks
      .filter(({ assignee }) => isMentorAssignee(assignee))
      .map(({ id }) => ({ taskKey: id!, code: MENTOR_UNAVAILABLE })),
  );
}

async function notifyDispatchFailure(tx: Tx, ctx: BusinessContext, plan: IntegrationPlanRow, code: string) {
  const { failureRecipientId } = plan.snapshot as unknown as SchemeView;
  if (failureRecipientId)
    await notifyMessage(
      tx,
      ctx,
      { businessType: 'onboarding_integration', businessId: plan.id },
      {
        recipientUserId: failureRecipientId,
        templateCode: 'onboarding_integration_dispatch_failed',
        payload: { code },
      },
    );
}

async function dispatch(tx: Tx, ctx: BusinessContext, plan: IntegrationPlanRow, task: IntegrationTaskRow, day: string) {
  const result = await resolveIntegrationAssignees(tx, plan, task, day);
  if (result.users) {
    for (let offset = 0; offset < result.users.length; offset += 200) {
      await tx
        .insert(assignees)
        .values(
          result.users
            .slice(offset, offset + 200)
            .map((userId) => ({ tenantId: plan.tenantId, taskId: task.id, userId })),
        )
        .onConflictDoNothing();
    }
  }
  if (result.code) await notifyDispatchFailure(tx, ctx, plan, result.code);
  return { taskKey: task.taskKey, taskId: task.id, assigneeCount: result.users?.length ?? 0, code: result.code };
}

export async function dispatchNewIntegrationTasks(
  tx: Tx,
  ctx: BusinessContext,
  plan: IntegrationPlanRow,
  rows: IntegrationTaskRow[],
  day: string,
) {
  const failures = mentorFailures(plan);
  for (const failure of failures) await notifyDispatchFailure(tx, ctx, plan, failure.code);
  const dispatched = [];
  for (const task of rows) if (task.status === 'open') dispatched.push(await dispatch(tx, ctx, plan, task, day));
  return [...failures, ...dispatched];
}

export function integrationOpeningDay(now: Date, timezone: string) {
  const localTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  }).format(now);
  return localTime >= '06:30' ? tenantLocalDate(now, timezone) : null;
}

export async function openScheduledIntegrationTask(tx: Tx, ctx: BusinessContext, taskId: string) {
  const day = integrationOpeningDay(ctx.now, ctx.timezone);
  if (!day) return { opened: false };
  const { plan, task } = await lockIntegrationTask(tx, ctx.tenantId, taskId);
  if (plan.status !== 'active' || task.status !== 'scheduled' || task.startOn > day) return { opened: false };
  if (isMentorAssignee(task.assignee)) {
    return { opened: false, code: MENTOR_UNAVAILABLE };
  }
  await tx
    .update(tasks)
    .set({ status: 'open', revision: task.revision + 1, updatedAt: ctx.now })
    .where(and(eq(tasks.tenantId, ctx.tenantId), eq(tasks.id, task.id)));
  const dispatched = await dispatch(tx, ctx, plan, task, day);
  await recordAudit(tx, {
    tenantId: ctx.tenantId,
    actorUserId: auditActor(ctx.userId),
    commandId: ctx.commandId,
    occurredAt: ctx.now,
    action: 'onboarding.integration_plan.open_task',
    objectType: INTEGRATION_PLAN_AUDIT,
    objectId: plan.id,
    before: { taskStatus: task.status, taskRevision: task.revision },
    after: { ...dispatched, taskStatus: 'open', taskRevision: task.revision + 1 },
  });
  const { code } = dispatched;
  return { opened: true, ...(code ? { code } : {}) };
}
