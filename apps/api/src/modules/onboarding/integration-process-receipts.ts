import {
  and,
  eq,
  onboardingIntegrationProcessBindings as processBindings,
  onboardingIntegrationTasks as tasks,
  sql,
  withTenant,
  type Db,
  type Tx,
} from '@italent/db';
import { recordAudit } from '../../audit/record.js';
import { AppError } from '../../errors.js';
import type { Authorizer } from '../../authorization.js';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import { activeTenants } from '../employment/active-tenants.js';
import { tagTenant } from '../employment/slot-monitor.js';
import { rethrowTagged } from './tenant-tag.js';
import { loadAssessment } from '../employment/assessment-store.js';
import { rowsOf } from '../employment/read-model.js';
import type { BusinessContext } from '../job/context.js';
import { createPermissionAuthorizer } from '../permission/index.js';
import { integrationDenied } from './integration-commands-access.js';
import { tryLockEmployee } from './employee-try-lock.js';
import { settleLockedIntegrationTask } from './integration-plans.js';
import { closeIntegrationTodos } from './integration-process.js';
import { requireBoundIntegrationActor, requireIntegrationFormReceipt } from './integration-task-complete.js';
import { lockIntegrationTask } from './integration-task-lock.js';
import type { MyIntegrationAccess } from './integration-task-access.js';
import type { IntegrationProcessRegistrations } from './integration-process-adapter.js';
import {
  activeProcessCycle,
  boundProcessAdapter,
  frozenProcessType,
  latestProcessBinding,
  verifiedProcessInstance,
} from './integration-process-lifecycle.js';
import { launchProcessRegistrations } from './integration-process-registry.js';
import { INTEGRATION_PLAN_AUDIT } from './integration-task-start.js';

interface Candidate {
  id: string;
  employeeId: string;
  assessmentId: string;
  eventId: string;
}

function receipts(tx: Tx, tenantId: string, now: Date, after: string | null) {
  return tx.execute(sql`
    SELECT t.id, p.employee_id AS "employeeId", t.assessment_id AS "assessmentId", event.id AS "eventId"
    FROM onboarding_integration_tasks t
    JOIN onboarding_integration_plans p ON p.tenant_id=t.tenant_id AND p.id=t.plan_id
    JOIN LATERAL (
      SELECT o.id FROM employment_outbox o WHERE o.tenant_id=t.tenant_id AND o.employee_id=p.employee_id
        AND o.event_type='employment.assessment.approve' AND o.object_id=t.assessment_id
        AND o.created_at <= ${now.toISOString()}::timestamptz
      ORDER BY o.created_at,o.id LIMIT 1
    ) event ON true
    WHERE t.tenant_id=${tenantId} AND t.status='open' AND p.status='active' AND t.assessment_receipt_at IS NULL
      AND t.assessment_id IS NOT NULL AND (${after}::uuid IS NULL OR t.id > ${after}::uuid)
    ORDER BY t.id LIMIT 100`);
}

async function applyReceipt(tx: Tx, ctx: BusinessContext, candidate: Candidate, authorize: Authorizer) {
  if (!(await tryLockEmployee(tx, ctx.tenantId, candidate.employeeId))) return;
  const locked = await lockIntegrationTask(tx, ctx.tenantId, candidate.id);
  const { plan, task } = locked;
  if (
    plan.status !== 'active' ||
    task.status !== 'open' ||
    task.assessmentReceiptAt ||
    task.assessmentId !== candidate.assessmentId
  )
    return;
  const assessment = await loadAssessment(tx, ctx.tenantId, candidate.assessmentId, true);
  if (assessment.status !== 'approved' || assessment.employeeId !== plan.employeeId) return;
  let allowed = true;
  try {
    await requireIntegrationFormReceipt(
      tx,
      { authorize, clock: () => ctx.now },
      { ...ctx, userId: assessment.initiatorUserId },
      task.id,
    );
  } catch (error) {
    if (!integrationDenied(error)) throw error;
    allowed = false;
  }
  if (allowed) {
    await settleLockedIntegrationTask(tx, { ...ctx, expectedRevision: task.revision }, locked, {
      assessmentId: assessment.id,
    });
    await closeIntegrationTodos(tx, ctx.tenantId, task.id, assessment.initiatorUserId);
  }
  // 当前授权失效即丢弃该批准回执。持久标记避免恢复旧授权后再次执行这次决定。
  await tx
    .update(tasks)
    .set({ assessmentReceiptAt: ctx.now })
    .where(and(eq(tasks.tenantId, ctx.tenantId), eq(tasks.id, task.id)));
}

export async function runIntegrationReceiptSlot(
  db: Db,
  clock: () => Date,
  onError: (error: unknown) => void,
  authorize = createPermissionAuthorizer(db, undefined, clock),
) {
  const now = clock();
  for await (const tenant of activeTenants(db, null)) {
    let after: string | null = null;
    for (;;) {
      const page: Candidate[] = await withTenant(db, tenant.id, async (tx) =>
        rowsOf<Candidate>(await receipts(tx, tenant.id, now, after)),
      ).catch(rethrowTagged(tenant.id));
      for (const candidate of page) {
        try {
          await withTenant(db, tenant.id, (tx) =>
            applyReceipt(
              tx,
              {
                tenantId: tenant.id,
                timezone: tenant.timezone,
                userId: SYSTEM_USER_ID,
                now,
                commandId: `be16-integration-approve:${candidate.eventId}`,
                expectedRevision: 0,
              },
              candidate,
              authorize,
            ),
          );
        } catch (error) {
          const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
          onError(tagTenant(new Error(`融入考核回执未处理（${code}）`), tenant.id));
        }
      }
      if (page.length < 100) break;
      after = page.at(-1)!.id;
    }
  }
}

interface BoundReceipt {
  eventId: string;
  taskId: string;
  instanceId: string;
  initiatorUserId: string;
  revision: number;
}

function boundReceipts(tx: Tx, ctx: BusinessContext, after?: string) {
  // §4：只从已提交的批准事件发现待处理项。已批准是终态，F-417 的看板日期刷新仍可推进实例 revision。
  return tx.execute(sql`
    SELECT o.id AS "eventId", b.task_id AS "taskId", o.object_id AS "instanceId", o.revision,
      i.initiator_user_id AS "initiatorUserId"
    FROM approval_outbox o
    JOIN onboarding_integration_process_bindings b
      ON b.tenant_id = o.tenant_id AND b.approval_instance_id = o.object_id
    JOIN approval_instances i ON i.tenant_id = b.tenant_id AND i.id = b.approval_instance_id
    JOIN onboarding_integration_tasks t ON t.tenant_id = b.tenant_id AND t.id = b.task_id
    JOIN onboarding_integration_plans p ON p.tenant_id = t.tenant_id AND p.id = t.plan_id
    WHERE o.tenant_id = ${ctx.tenantId} AND o.event_type = 'approval.instance.approved'
      AND o.object_type = 'approval-instance' AND o.created_at <= ${ctx.now.toISOString()}::timestamptz
      AND i.status = 'approved' AND o.revision <= i.revision
      AND t.status = 'open' AND p.status = 'active' AND b.approval_receipt_revision IS NULL
      AND NOT EXISTS (SELECT 1 FROM onboarding_integration_process_bindings latest
        WHERE latest.tenant_id = b.tenant_id AND latest.task_id = b.task_id AND latest.launch_no > b.launch_no)
      AND (${after ?? null}::uuid IS NULL OR o.id > ${after ?? null}::uuid)
    ORDER BY o.id LIMIT 100`);
}

async function allowsBoundReceipt(authorize: () => Promise<void>) {
  try {
    await authorize();
    return true;
  } catch (error) {
    if (!integrationDenied(error)) throw error;
    return false;
  }
}

async function applyBoundReceipt(
  tx: Tx,
  deps: MyIntegrationAccess,
  ctx: BusinessContext,
  receipt: BoundReceipt,
  registrations: IntegrationProcessRegistrations,
) {
  const { tenantId } = ctx;
  const locked = await lockIntegrationTask(tx, tenantId, receipt.taskId, ctx);
  const { plan, task } = locked;
  if (plan.status !== 'active' || task.status !== 'open' || task.action?.type !== 'process') return;
  const binding = await latestProcessBinding(tx, tenantId, task.id);
  if (binding?.approvalInstanceId !== receipt.instanceId || binding.approvalReceiptRevision !== null) return;
  const type = frozenProcessType(task);
  if (binding.approvalType !== type || !(await activeProcessCycle(tx, ctx, plan))) return;
  const adapter = boundProcessAdapter(type, registrations);
  const actor = {
    ...ctx,
    userId: receipt.initiatorUserId,
    expectedRevision: task.revision,
    commandId: `integration-process-approved:${receipt.eventId}`,
  };
  // 先复核并锁任务的办理关系。实例发起人在取到业务、审批锁后仍需和候选中的发起人一致。
  const taskAllowed = await allowsBoundReceipt(() => requireBoundIntegrationActor(tx, deps, actor, locked));
  const instance = await verifiedProcessInstance(tx, tenantId, plan, type, adapter, binding);
  if (
    instance?.status !== 'approved' ||
    instance.revision < receipt.revision ||
    instance.initiatorUserId !== actor.userId
  )
    return;
  const allowed = taskAllowed && (await allowsBoundReceipt(() => adapter.authorizeReceipt(tx, actor, plan, binding)));
  const outcome = allowed ? 'completed' : 'discarded';
  if (outcome === 'completed') {
    // 业务单和审批实例引用保存在绑定表，任务结果与审计沿原任务对象披露口径。
    await settleLockedIntegrationTask(tx, actor, locked, {});
    await closeIntegrationTodos(tx, tenantId, task.id, actor.userId);
  } else {
    await recordAudit(tx, {
      tenantId,
      actorUserId: null,
      commandId: actor.commandId,
      occurredAt: ctx.now,
      action: 'onboarding.integration_plan.discard_process_receipt',
      objectType: INTEGRATION_PLAN_AUDIT,
      objectId: plan.id,
      before: null,
      after: { taskId: task.id, approvalReceiptResult: outcome },
    });
  }
  await tx
    .update(processBindings)
    .set({
      approvalReceiptRevision: receipt.revision,
      approvalReceiptResult: outcome,
    })
    .where(
      and(
        eq(processBindings.tenantId, tenantId),
        eq(processBindings.taskId, task.id),
        eq(processBindings.launchNo, binding.launchNo),
      ),
    );
}

/** F-617 §4：受信调用方按租户逐页消费。 */
export async function runBoundIntegrationReceiptPage(
  deps: MyIntegrationAccess & { db: Db },
  ctx: BusinessContext,
  registrations: IntegrationProcessRegistrations,
  after?: string,
  onError: (error: unknown) => void = (error) => {
    throw error;
  },
) {
  const page = await withTenant(deps.db, ctx.tenantId, async (tx) =>
    rowsOf<BoundReceipt>(await boundReceipts(tx, ctx, after)),
  );
  for (const candidate of page) {
    try {
      await withTenant(deps.db, ctx.tenantId, (tx) => applyBoundReceipt(tx, deps, ctx, candidate, registrations));
    } catch (error) {
      onError(error);
    }
  }
  return page.length === 100 ? page.at(-1)!.eventId : undefined;
}

/** F-617c：生产回执轮询。按租户翻页消费已批准事件，授权器与定时器其余部分共用同一份（默认取平台授权器）。 */
export async function runIntegrationProcessReceiptSlot(
  db: Db,
  clock: () => Date,
  onError: (error: unknown) => void,
  authorize = createPermissionAuthorizer(db, undefined, clock),
) {
  const now = clock();
  const deps = { db, authorize, clock };
  const registrations = launchProcessRegistrations(deps);
  for await (const tenant of activeTenants(db, null)) {
    const ctx = {
      tenantId: tenant.id,
      timezone: tenant.timezone,
      userId: SYSTEM_USER_ID,
      now,
      commandId: 'be16-integration-process',
      expectedRevision: 0,
    };
    let after: string | undefined;
    do {
      after = await runBoundIntegrationReceiptPage(deps, ctx, registrations, after, (error) => {
        const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
        onError(tagTenant(new Error(`融入办理流程回执未处理（${code}）`), tenant.id));
      }).catch((error: unknown) => {
        onError(tagTenant(error, tenant.id));
        return undefined;
      });
    } while (after);
  }
}
