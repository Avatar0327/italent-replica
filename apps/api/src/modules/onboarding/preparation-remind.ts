/**
 * 准备事项的手动发起 / 催办与生产定时（R2-T01 §8；16a-3b）。
 * 通知只登记站内待发（pending）；重复调度由通知键去重，不多发。锁序与发起内核一致：员工 → 业务头 → 阶段 → 任务。
 */
import { and, eq, inArray, onboardingPreparationTasks as tasks, sql, withTenant, type Db, type Tx } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { AppError } from '../../errors.js';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import { activeTenants } from '../employment/active-tenants.js';
import { lockPendingEntry } from '../employment/employee-status.js';
import { entryCaseContext } from '../employment/entry-case.js';
import { entryLifecyclePort, type EntryCaseWriteRef } from '../employment/onboarding-entry-port.js';
import { rowsOf } from '../employment/read-model.js';
import { lockEmploymentEmployee } from '../employment/record-store.js';
import type { EmploymentContext } from '../employment/types.js';
import { launchEntryPreparations } from './preparation-launch.js';
import { listDuePreparations } from './preparation-launch-read.js';
import { notifyOpenAssignees } from './preparation-notify.js';

const BATCH_SIZE = 100;
type Receipt = { itemId: string; taskId?: string; revision?: number; status: string; code?: string };

/** 发起后给已开启任务的当前办理人登记待办通知；同任务同接收人只登记一次。 */
async function notifyOpened(tx: Tx, ctx: EmploymentContext, receipts: readonly Receipt[]) {
  const opened = receipts.filter((receipt) => receipt.status === 'open' && receipt.taskId);
  if (!opened.length) return;
  const rows = await tx
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, ctx.tenantId),
        inArray(
          tasks.id,
          opened.map((receipt) => receipt.taskId!),
        ),
      ),
    );
  for (const task of rows) await notifyOpenAssignees(tx, entryCaseContext(ctx), task, 'todo');
}

export async function startEntryPreparations(
  tx: Tx,
  ctx: EmploymentContext,
  ref: EntryCaseWriteRef,
  mode: 'auto' | 'manual',
  itemIds?: readonly string[],
) {
  const receipts = await launchEntryPreparations(tx, ctx, ref, mode, itemIds);
  await notifyOpened(tx, ctx, receipts);
  return receipts;
}

/** 手动催办：只催已开启（待办）的任务，以命令 ID 为周期，重放同命令不重复登记。 */
export async function remindEntryPreparations(
  tx: Tx,
  ctx: EmploymentContext,
  ref: EntryCaseWriteRef,
  itemIds: readonly string[],
): Promise<Receipt[]> {
  await lockPendingEntry(tx, { ...ctx, expectedRevision: ref.businessRevision }, ref.businessId);
  const stage = await entryLifecyclePort().lockForWrite(tx, entryCaseContext(ctx), ref, ['pending']);
  const rows = await tx
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, ctx.tenantId),
        eq(tasks.caseId, stage.id),
        inArray(tasks.itemId, [...itemIds]),
        eq(tasks.status, 'open'),
      ),
    )
    .for('update');
  const byItem = new Map(rows.map((row) => [row.itemId, row]));
  const receipts: Receipt[] = [];
  for (const itemId of itemIds) {
    const task = byItem.get(itemId);
    if (!task) {
      receipts.push({ itemId, status: 'failed', code: 'PREPARATION_NOT_OPEN' });
      continue;
    }
    await notifyOpenAssignees(tx, entryCaseContext(ctx), task, 'urge', ctx.commandId);
    receipts.push({ itemId, taskId: task.id, revision: task.revision, status: 'reminded' });
  }
  return receipts;
}

type Candidate = EntryCaseWriteRef;

/** 候选 = 已到期的预定任务 + 还没有任何任务的待入职阶段（首次发起）。 */
async function launchCandidates(tx: Tx, tenantId: string, day: string) {
  const due = await listDuePreparations(tx, tenantId, day, BATCH_SIZE);
  const fresh = rowsOf<Candidate>(
    await tx.execute(sql`
    SELECT c.id AS "caseId", c.revision AS "caseRevision", c.employee_id AS "employeeId",
      b.id AS "businessId", b.revision AS "businessRevision"
    FROM onboarding_entry_cases c
    JOIN employment_business_objects b ON b.tenant_id=c.tenant_id AND b.id=c.current_business_id
    WHERE c.tenant_id=${tenantId} AND c.state='pending'
      AND NOT EXISTS (SELECT 1 FROM onboarding_preparation_tasks t WHERE t.tenant_id=c.tenant_id AND t.case_id=c.id)
    ORDER BY c.id LIMIT ${BATCH_SIZE}
  `),
  );
  return [...new Map([...due, ...fresh].map((row) => [row.caseId, row as Candidate])).values()];
}

async function remindCandidates(tx: Tx, tenantId: string, day: string) {
  return rowsOf<Candidate>(
    await tx.execute(sql`
    SELECT DISTINCT c.id AS "caseId", c.revision AS "caseRevision", c.employee_id AS "employeeId",
      b.id AS "businessId", b.revision AS "businessRevision"
    FROM onboarding_preparation_tasks t
    JOIN onboarding_entry_cases c ON c.tenant_id=t.tenant_id AND c.id=t.case_id
    JOIN employment_business_objects b ON b.tenant_id=c.tenant_id AND b.id=c.current_business_id
    WHERE t.tenant_id=${tenantId} AND t.status='open' AND t.next_remind_on<=${day}::date
      AND c.state='pending' AND t.case_revision=c.revision
    ORDER BY c.id LIMIT ${BATCH_SIZE}
  `),
  );
}

/** 到期自动催办：每任务每日一次；推进 nextRemindOn 只清空，不动任务版本，避免打断办理人的 If-Match。 */
async function remindDueTasks(tx: Tx, ctx: EmploymentContext, ref: Candidate, day: string) {
  await lockPendingEntry(tx, { ...ctx, expectedRevision: ref.businessRevision }, ref.businessId);
  const stage = await entryLifecyclePort().lockForWrite(tx, entryCaseContext(ctx), ref, ['pending']);
  const due = await tx
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, ctx.tenantId),
        eq(tasks.caseId, stage.id),
        eq(tasks.status, 'open'),
        eq(tasks.caseRevision, stage.revision),
        sql`${tasks.nextRemindOn} <= ${day}::date`,
      ),
    )
    .for('update');
  for (const task of due) {
    await notifyOpenAssignees(tx, entryCaseContext(ctx), task, 'urge', day);
    await tx
      .update(tasks)
      .set({ nextRemindOn: null, updatedAt: ctx.now })
      .where(and(eq(tasks.tenantId, ctx.tenantId), eq(tasks.id, task.id)));
  }
}

/** 阶段已改期、取消或被他人先处理：候选过期，下一轮按最新队列状态恢复，不算错误。 */
function stale(error: unknown) {
  return error instanceof AppError && (error.status === 409 || error.status === 404);
}

export async function runPreparationSlot(db: Db, clock: () => Date, onError: (error: unknown) => void) {
  for await (const tenant of activeTenants(db, null)) {
    const day = tenantLocalDate(clock(), tenant.timezone);
    const jobs = [
      {
        label: 'launch',
        find: launchCandidates,
        run: (tx: Tx, ctx: EmploymentContext, ref: Candidate) => startEntryPreparations(tx, ctx, ref, 'auto'),
      },
      {
        label: 'remind',
        find: remindCandidates,
        run: (tx: Tx, ctx: EmploymentContext, ref: Candidate) => remindDueTasks(tx, ctx, ref, day),
      },
    ];
    for (const job of jobs) {
      const targets = await withTenant(db, tenant.id, (tx) => job.find(tx, tenant.id, day));
      for (const ref of targets) {
        const ctx: EmploymentContext = {
          tenantId: tenant.id,
          timezone: tenant.timezone,
          userId: SYSTEM_USER_ID,
          now: clock(),
          commandId: `be16-prep-${job.label}:${ref.caseId}:${day}`,
          expectedRevision: 0,
        };
        try {
          await withTenant(db, tenant.id, async (tx) => {
            await lockEmploymentEmployee(tx, ctx, ref.employeeId);
            await job.run(tx, ctx, ref);
          });
        } catch (error) {
          if (!stale(error)) onError(new Error('准备事项定时作业事务未确认，下一轮按任务状态恢复'));
        }
      }
    }
  }
}
