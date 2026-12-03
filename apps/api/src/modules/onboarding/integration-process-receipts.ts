import { and, eq, onboardingIntegrationTasks as tasks, sql, withTenant, type Db, type Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import type { Authorizer } from '../../authorization.js';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import { activeTenants } from '../employment/active-tenants.js';
import { loadAssessment } from '../employment/assessment-store.js';
import { rowsOf } from '../employment/read-model.js';
import type { BusinessContext } from '../job/context.js';
import { createPermissionAuthorizer } from '../permission/index.js';
import { integrationDenied } from './integration-commands-access.js';
import { tryLockEmployee } from './employee-try-lock.js';
import { settleLockedIntegrationTask } from './integration-plans.js';
import { closeIntegrationTodos } from './integration-process.js';
import { requireIntegrationFormReceipt } from './integration-task-complete.js';
import { lockIntegrationTask } from './integration-task-lock.js';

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
      );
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
          onError(new Error(`融入考核回执未处理（${code}）`));
        }
      }
      if (page.length < 100) break;
      after = page.at(-1)!.id;
    }
  }
}
