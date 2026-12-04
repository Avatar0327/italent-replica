import { sql, type IntegrationPoolCategory, type Tx } from '@italent/db';
import { lockEmploymentEmployee } from '../employment/record-store.js';
import { buttonResource, tenantLocalDate } from '@italent/domain';
import { z } from 'zod';
import { requirePermission } from '../../authorization.js';
import { runCommand } from '../../commands.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { rowsOf } from '../employment/read-model.js';
import type { BusinessContext } from '../job/context.js';
import { authorizeInTransaction } from '../permission/module-access.js';
import { requireObjectWrite } from '../permission/object-write.js';
import { settleLockedIntegrationTask } from './integration-plans.js';
import { checkIntegrationPoolAction, integrationProcessUnavailable } from './integration-pool-input.js';
import { assertRevision } from '../employment/context.js';
import { integrationConflict } from './integration-commands-access.js';
import {
  closeIntegrationTodos,
  requireIntegrationAssessment,
  startIntegrationAssessment,
} from './integration-process.js';
import { resolveIntegrationAssignees, type IntegrationTaskRow } from './integration-assignee.js';
import {
  MY_INTEGRATION,
  myDelegationSql,
  requireMyIntegrationView,
  type MyIntegrationAccess,
} from './integration-task-access.js';
import { integrationMissing, lockIntegrationTask } from './integration-task-lock.js';

export const INTEGRATION_FORM_COMMAND = 'POST /api/tenant/onboarding/my/integration/tasks/:id/complete';

async function requireFormFields(tx: Tx, deps: MyIntegrationAccess, ctx: TenantContext) {
  const fields = await requireMyIntegrationView(tx, deps, ctx);
  if (fields && !['revision', 'status'].every((field) => fields.has(field)))
    throw new AppError('FORBIDDEN', '没有查看融入办理表单或回执的权限');
  const authorize = authorizeInTransaction(deps.authorize, tx);
  await requireObjectWrite(authorize, ctx, {
    objectCode: MY_INTEGRATION,
    operation: 'update',
    payload: {},
  });
  await requirePermission(authorize, {
    ...ctx,
    action: 'object.button',
    resource: buttonResource(MY_INTEGRATION, 'BE16.IntegrationComplete', 'detail'),
  });
  return { authorize, fields };
}

async function requireFormDelegation(tx: Tx, ctx: TenantContext, id: string, lock: boolean) {
  const [allowed] = rowsOf(
    await tx.execute(sql`
    SELECT a.user_id FROM onboarding_integration_assignees a
    JOIN onboarding_integration_tasks t ON t.tenant_id = a.tenant_id AND t.id = a.task_id
    JOIN onboarding_integration_plans p ON p.tenant_id = t.tenant_id AND p.id = t.plan_id
    WHERE a.tenant_id = ${ctx.tenantId} AND a.task_id = ${id}::uuid AND a.user_id = ${ctx.userId}::uuid
      AND a.active AND (${myDelegationSql(ctx)}) ${lock ? sql`FOR UPDATE OF a` : sql``}
  `),
  );
  if (!allowed) throw integrationMissing();
}

async function checkedTask(tx: Tx, deps: MyIntegrationAccess, ctx: BusinessContext, id: string, lock: boolean) {
  const { authorize, fields } = await requireFormFields(tx, deps, ctx);
  await requireFormDelegation(tx, ctx, id, false);
  const [head] = rowsOf<{ employeeId: string }>(
    await tx.execute(sql`
    SELECT p.employee_id AS "employeeId" FROM onboarding_integration_tasks t
    JOIN onboarding_integration_plans p ON p.id = t.plan_id AND p.tenant_id = t.tenant_id
    WHERE t.tenant_id = ${ctx.tenantId} AND t.id = ${id}::uuid`),
  );
  if (!head) throw integrationMissing();
  if (lock) await lockEmploymentEmployee(tx, ctx, head.employeeId);
  const { plan, task } = await lockIntegrationTask(tx, ctx.tenantId, id);
  await requireFormDelegation(tx, ctx, id, lock);
  const resolved = await resolveIntegrationAssignees(tx, plan, task, tenantLocalDate(ctx.now, ctx.timezone));
  if (!resolved.users?.includes(ctx.userId)) throw integrationMissing();
  if (task.action?.type === 'process') throw integrationProcessUnavailable('execution');
  if (task.action?.assessmentType) await requireIntegrationAssessment(tx, deps, ctx, plan, task);
  else {
    if (fields && !fields.has('formValues')) throw new AppError('FORBIDDEN', '没有查看融入办理表单的权限');
    await requireObjectWrite(authorize, ctx, {
      objectCode: MY_INTEGRATION,
      operation: 'update',
      payload: { formValues: true },
    });
  }
  return { plan, task };
}

export async function requireIntegrationFormReceipt(tx: Tx, deps: MyIntegrationAccess, ctx: TenantContext, id: string) {
  await checkedTask(tx, deps, { ...ctx, now: deps.clock(), commandId: '', expectedRevision: 0 }, id, true);
}

const valuesByKind = { text: z.string(), number: z.number(), boolean: z.boolean(), date: z.iso.date() };

function validatedForm(task: IntegrationTaskRow, values: Record<string, unknown>) {
  if (!task.action || task.action.assessmentType !== null)
    throw new AppError('CONFLICT', '融入任务不是纯表单任务', { reason: 'INTEGRATION_TASK_NOT_FORM' });
  const action = checkIntegrationPoolAction(task.category as IntegrationPoolCategory, {
    type: 'form',
    fields: task.action.formFields,
  });
  if (action.type !== 'form') throw new AppError('CONFLICT', '融入任务不是纯表单任务');
  const shape = Object.fromEntries(
    action.fields.map(({ code, kind, required }) => [
      code,
      required ? valuesByKind[kind] : valuesByKind[kind].optional(),
    ]),
  );
  const result = z.strictObject(shape).safeParse(values);
  if (!result.success) throw new AppError('VALIDATION_FAILED', '融入办理表单字段不合法', result.error.issues);
  return result.data;
}

export function completeIntegrationForm(
  deps: MyIntegrationAccess & Pick<TenantRouteDeps, 'db'>,
  ctx: BusinessContext,
  id: string,
  key: string | undefined,
  values: Record<string, unknown>,
) {
  let locked: Awaited<ReturnType<typeof lockIntegrationTask>>;
  return runCommand(deps.db, ctx, {
    id: key,
    commandType: INTEGRATION_FORM_COMMAND,
    voidRef: id,
    fingerprint: { action: 'integration.complete-form', id, revision: ctx.expectedRevision, values },
    guard: {
      before: async (tx) => {
        locked = await checkedTask(tx, deps, ctx, id, true);
      },
    },
    execute: async (tx, commandId) => {
      const { plan, task } = locked;
      if (task.action?.assessmentType) {
        if (plan.status !== 'active' || task.status !== 'open')
          throw integrationConflict('INTEGRATION_TASK_NOT_OPEN', '融入任务当前不可办理');
        assertRevision(ctx.expectedRevision, task.revision);
        return {
          status: 200,
          body: await startIntegrationAssessment(tx, deps, { ...ctx, commandId }, plan, task, values),
        };
      }
      const result = await settleLockedIntegrationTask(
        tx,
        { ...ctx, commandId },
        locked,
        validatedForm(locked.task, values),
        { auditFormValues: true },
      );
      await closeIntegrationTodos(tx, ctx.tenantId, id, ctx.userId);
      return { status: 200, body: { id, revision: result.taskRevision, status: 'completed' } };
    },
  });
}
