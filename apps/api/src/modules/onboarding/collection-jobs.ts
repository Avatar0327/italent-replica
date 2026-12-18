import {
  and,
  asc,
  eq,
  inArray,
  lte,
  sql,
  employmentBusinessObjects as businesses,
  employmentOutbox as events,
  onboardingCollectionJobs as jobs,
  onboardingEntryCases as cases,
  withTenant,
  type Db,
  type OnboardingEntryCase,
  type Tx,
} from '@italent/db';
import { asUuid, tryAdvisoryLock } from '../../advisory-lock.js';
import { AppError } from '../../errors.js';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import { activeTenants } from '../employment/active-tenants.js';
import { tagTenant } from '../employment/slot-monitor.js';
import type { EmploymentContext } from '../employment/types.js';
import type { EntryLifecycleContext } from '../employment/onboarding-entry-port.js';
import { startCollection } from './collection-tasks.js';
import { tryLockEmployee } from './employee-try-lock.js';
import { slotPages } from './slot-paging.js';
import { resultFailure } from './tenant-tag.js';

const unfinished = inArray(jobs.status, ['pending', 'failed']);
const jobKey = (tenantId: string, caseId: string) => and(eq(jobs.tenantId, tenantId), eq(jobs.caseId, caseId));
const BATCH_SIZE = 100;

export async function enqueueCollectionCreation(tx: Tx, ctx: EntryLifecycleContext, stage: OnboardingEntryCase) {
  await tx
    .insert(jobs)
    .values({
      tenantId: ctx.tenantId,
      caseId: stage.id,
      nextAttemptAt: ctx.now,
      updatedAt: ctx.now,
    })
    .onConflictDoNothing();
}

export async function retireCollectionCreation(tx: Tx, ctx: EntryLifecycleContext, stage: OnboardingEntryCase) {
  await tx
    .update(jobs)
    .set({ status: 'skipped', reason: 'ENTRY_CASE_CLOSED', updatedAt: ctx.now })
    .where(and(jobKey(ctx.tenantId, stage.id), unfinished));
}

async function creationTargets(tx: Tx, tenantId: string, now: Date, after: string | null) {
  return tx
    .select({ id: jobs.caseId, employeeId: cases.employeeId })
    .from(jobs)
    .innerJoin(cases, and(eq(cases.tenantId, jobs.tenantId), eq(cases.id, jobs.caseId)))
    .where(
      and(
        eq(jobs.tenantId, tenantId),
        unfinished,
        lte(jobs.nextAttemptAt, now),
        after ? sql`${jobs.caseId} > ${after}::uuid` : sql`true`,
        // 只消费既有任职事务 outbox 中的首次创建。改期内重建的事件不能另开采集任务。
        sql`EXISTS (SELECT 1 FROM ${events} WHERE ${events.tenantId} = ${cases.tenantId}
        AND ${events.employeeId} = ${cases.employeeId} AND ${events.businessId} = ${cases.rootBusinessId}
        AND ${events.eventType} = 'employment.business.create')`,
      ),
    )
    .orderBy(asc(jobs.caseId))
    .limit(BATCH_SIZE);
}

function jobFailure(error: unknown, ctx: EmploymentContext, attempts: number) {
  if (error instanceof AppError) {
    const reason = (error.details as { reason?: string } | undefined)?.reason;
    if (reason === 'NOT_PENDING_ENTRY' || reason === 'ENTRY_CANCELLED') return { status: 'skipped' as const, reason };
    if (reason === 'COLLECTION_RULE_AMBIGUOUS') return { status: 'skipped' as const, reason };
  }
  return {
    status: 'failed' as const,
    reason: error instanceof AppError ? error.code : 'INTERNAL_ERROR',
    nextAttemptAt: new Date(ctx.now.getTime() + Math.min(60_000 * 2 ** (attempts - 1), 3_600_000)),
  };
}

async function consumeCreation(tx: Tx, ctx: EmploymentContext, target: { id: string; employeeId: string }) {
  // 跨进程互斥（F-596）：同租户同阶段的建槽只放一个实例进入；锁键含规范化租户 UUID，事务结束自动释放。
  // 拿不到说明别的实例正在处理这一阶段，原样跳过（作业状态、尝试次数都不动），下一轮再取。只试取不等待，不会与员工锁互等。
  if (!(await tryAdvisoryLock(tx, 'be16:collection-creation:', asUuid(ctx.tenantId), ':', asUuid(target.id)))) return;
  // 领取之前先锁员工。取消、替换、完成与人工发起也在该锁下持有阶段。
  // 定时槽遇忙锁只跳过本作业，不排队等 HR 事务：作业状态与尝试次数不动，下一轮再取。
  if (!(await tryLockEmployee(tx, ctx.tenantId, target.employeeId))) return;
  const key = jobKey(ctx.tenantId, target.id);
  const [job] = await tx
    .select()
    .from(jobs)
    .where(and(key, unfinished, lte(jobs.nextAttemptAt, ctx.now)))
    .for('update');
  if (!job) return;
  const [stage] = await tx
    .select({
      caseId: cases.id,
      employeeId: cases.employeeId,
      businessId: cases.currentBusinessId,
      caseRevision: cases.revision,
      businessRevision: businesses.revision,
    })
    .from(cases)
    .innerJoin(
      businesses,
      and(
        eq(businesses.tenantId, cases.tenantId),
        eq(businesses.id, cases.currentBusinessId),
        eq(businesses.employeeId, cases.employeeId),
      ),
    )
    .where(and(eq(cases.tenantId, ctx.tenantId), eq(cases.id, target.id), eq(cases.state, 'pending')));
  const attempts = job.attempts + 1;
  const outcome = await tx
    .transaction(async (nested) => {
      if (!stage) return { status: 'skipped' as const, reason: 'ENTRY_CASE_CLOSED' };
      const result = await startCollection(nested, ctx, stage, 'auto');
      return result.status === 'skipped'
        ? { status: 'skipped' as const, reason: result.reason }
        : { status: 'done' as const, reason: null };
    })
    .catch((error: unknown) => jobFailure(error, ctx, attempts));
  await tx
    .update(jobs)
    .set({ ...outcome, attempts, updatedAt: ctx.now })
    .where(key);
  return outcome.status === 'failed' ? outcome.reason : undefined;
}

export async function runCollectionCreationSlot(
  db: Db,
  clock: () => Date,
  onError: (error: unknown) => void,
  report?: (error: unknown) => void,
) {
  for await (const tenant of activeTenants(db, null)) {
    for await (const target of slotPages(db, tenant.id, (tx, after) =>
      creationTargets(tx, tenant.id, clock(), after),
    )) {
      const ctx = {
        tenantId: tenant.id,
        timezone: tenant.timezone,
        userId: SYSTEM_USER_ID,
        now: clock(),
        commandId: `be16-collection:${target.id}`,
        expectedRevision: 0,
      };
      try {
        const failed = await withTenant(db, tenant.id, (tx) => consumeCreation(tx, ctx, target));
        if (failed) report?.(resultFailure(failed, tenant.id)); // 保存点回滚、作业已记 failed：提交后按租户登记
      } catch {
        onError(tagTenant(new Error('采集创建作业事务未确认，下一轮按队列状态恢复'), tenant.id));
      }
    }
  }
}
