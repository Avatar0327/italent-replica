import {
  and,
  eq,
  onboardingIntegrationPlans as plans,
  onboardingIntegrationTasks as tasks,
  type Tx,
} from '@italent/db';
import { advisoryLock, asUuid, tryAdvisoryLock } from '../../advisory-lock.js';
import { AppError } from '../../errors.js';
import { lockEmploymentEmployee } from '../employment/record-store.js';
import type { BusinessContext } from '../job/context.js';

export const integrationMissing = () => new AppError('NOT_FOUND', '融入计划或任务不存在');

const staffLock = (tenantId: string, staffId: string) =>
  [asUuid(tenantId), ':integration-plan:', asUuid(staffId)] as const;

export const lockIntegrationStaff = (tx: Tx, tenantId: string, staffId: string) =>
  advisoryLock(tx, ...staffLock(tenantId, staffId));

export const tryLockIntegrationStaff = (tx: Tx, tenantId: string, staffId: string) =>
  tryAdvisoryLock(tx, ...staffLock(tenantId, staffId));

export async function lockIntegrationPlan(tx: Tx, tenantId: string, planId: string, actor?: BusinessContext) {
  const where = and(eq(plans.tenantId, tenantId), eq(plans.id, planId));
  const [head] = await tx.select({ staffId: plans.staffId, employeeId: plans.employeeId }).from(plans).where(where);
  if (!head) throw integrationMissing();
  if (actor) await lockEmploymentEmployee(tx, actor, head.employeeId);
  await lockIntegrationStaff(tx, tenantId, head.staffId);
  const [plan] = await tx.select().from(plans).where(where).for('update');
  if (!plan) throw integrationMissing();
  return plan;
}

export async function lockIntegrationTask(tx: Tx, tenantId: string, taskId: string, actor?: BusinessContext) {
  const where = and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId));
  const [head] = await tx.select({ planId: tasks.planId }).from(tasks).where(where);
  if (!head) throw integrationMissing();
  const plan = await lockIntegrationPlan(tx, tenantId, head.planId, actor);
  const [task] = await tx.select().from(tasks).where(where).for('update');
  if (!task) throw integrationMissing();
  return { plan, task };
}
