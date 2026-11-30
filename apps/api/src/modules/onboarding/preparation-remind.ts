/**
 * 准备事项的手动发起 / 催办与生产定时（R2-T01 §8；16a-3b1 手动、16a-3b2 定时）。
 * 通知只登记站内待发（pending）；重复调度由通知键去重，不多发。锁序与发起内核一致：员工 → 业务头 → 阶段 → 任务。
 */
import { and, eq, inArray, onboardingPreparationTasks as tasks, sql, withTenant, type Db, type Tx } from '@italent/db';
import { addDays, tenantLocalDate } from '@italent/domain';
import { AppError } from '../../errors.js';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import { activeTenants } from '../employment/active-tenants.js';
import { lockPendingEntry } from '../employment/employee-status.js';
import { entryCaseContext } from '../employment/entry-case.js';
import { entryLifecyclePort, type EntryCaseWriteRef } from '../employment/onboarding-entry-port.js';
import { rowsOf } from '../employment/read-model.js';
import type { EmploymentContext } from '../employment/types.js';
import { tryLockEmployee } from './employee-try-lock.js';
import { launchEntryPreparations } from './preparation-launch.js';
import { listDuePreparations } from './preparation-launch-read.js';
import { notifyOpenAssignees } from './preparation-notify.js';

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
    // 手动催办周期键带 cmd: 前缀，3b2 自动催办用 day: 前缀，两者不相撞（§8）
    await notifyOpenAssignees(tx, entryCaseContext(ctx), task, 'urge', `cmd:${ctx.commandId}`);
    receipts.push({ itemId, taskId: task.id, revision: task.revision, status: 'reminded' });
  }
  return receipts;
}

/** 候选带着读到时的调度快照：阶段版本 + 发起失败次数 = 这次尝试的标识，记账时据此防止旧尝试覆盖新状态。 */
type Candidate = EntryCaseWriteRef & { epoch: number; failures: number };
type TenantRef = { id: string; timezone: string };

const BATCH_SIZE = 100;
const CANDIDATE_COLUMNS = sql`c.id AS "caseId", c.revision AS "caseRevision", c.employee_id AS "employeeId",
  b.id AS "businessId", b.revision AS "businessRevision", c.prep_epoch AS epoch, c.prep_failures AS failures`;

/**
 * 候选 = 已到期的预定任务 + 待重试 / 待扫描的待入职阶段（首次发起、已办 / 已关闭后补发都在内，按事项判断欠缺）。
 * 扫描时刻和退避时间存在阶段行上（prep_checked_at / prep_retry_at），每轮取一个有界窗口并推进，
 * 前 100 个都不匹配也不会永远占着窗口；改期 / 恢复 / 编辑换代时清零（resetPreparationSchedule）。
 * 重试到期的阶段不看扫描标记；退避为空时，租户业务日换了、或扫描后规则 / 事项有改动（updated_at 晚于扫描时刻）也重新入选。
 */
async function launchCandidates(tx: Tx, tenant: TenantRef, now: Date) {
  const day = tenantLocalDate(now, tenant.timezone);
  const tenantId = tenant.id;
  const due = await listDuePreparations(tx, tenantId, day, BATCH_SIZE, undefined, now);
  const changed = (table: string) =>
    sql.raw(`EXISTS (SELECT 1 FROM ${table} x
    WHERE x.tenant_id=c.tenant_id AND x.updated_at>c.prep_checked_at)`);
  const fresh = rowsOf<Candidate>(
    await tx.execute(sql`
    SELECT ${CANDIDATE_COLUMNS}
    FROM onboarding_entry_cases c
    JOIN employment_business_objects b ON b.tenant_id=c.tenant_id AND b.id=c.current_business_id
    WHERE c.tenant_id=${tenantId} AND c.state='pending' AND (
      c.prep_retry_at<=${now.toISOString()}::timestamptz OR (c.prep_retry_at IS NULL AND (
        c.prep_checked_at IS NULL OR (c.prep_checked_at AT TIME ZONE ${tenant.timezone})::date<>${day}::date
        OR ${changed('onboarding_preparation_rules')} OR ${changed('onboarding_preparation_items')})))
    ORDER BY c.id LIMIT ${BATCH_SIZE}
  `),
  );
  return [...new Map([...due, ...fresh].map((row) => [row.caseId, row])).values()];
}

async function remindCandidates(tx: Tx, tenant: TenantRef, now: Date) {
  const [tenantId, day] = [tenant.id, tenantLocalDate(now, tenant.timezone)];
  return rowsOf<Candidate>(
    await tx.execute(sql`
    SELECT DISTINCT ${CANDIDATE_COLUMNS}
    FROM onboarding_preparation_tasks t
    JOIN onboarding_entry_cases c ON c.tenant_id=t.tenant_id AND c.id=t.case_id
    JOIN employment_business_objects b ON b.tenant_id=c.tenant_id AND b.id=c.current_business_id
    WHERE t.tenant_id=${tenantId} AND t.status='open' AND t.next_remind_on<=${day}::date
      AND c.state='pending' AND t.case_revision=c.revision
      AND (c.prep_remind_retry_at IS NULL OR c.prep_remind_retry_at<=${now.toISOString()}::timestamptz)
    ORDER BY c.id LIMIT ${BATCH_SIZE}
  `),
  );
}

/**
 * 到期自动催办：每任务每个租户业务日一次（自动日键 `day:`）。催办后 nextRemindOn 推进到下一业务日，
 * 到入职日（含）为止，之后清空；不动任务版本，避免打断办理人的 If-Match。
 */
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
  const next = addDays(day, 1);
  for (const task of due) {
    // 轮询错过入职日后恢复：业务日已过入职日就只清理调度日期，不补发过期催办
    if (day <= stage.pendingDate) await notifyOpenAssignees(tx, entryCaseContext(ctx), task, 'urge', `day:${day}`);
    await tx
      .update(tasks)
      .set({ nextRemindOn: next <= stage.pendingDate ? next : null, updatedAt: ctx.now })
      .where(and(eq(tasks.tenantId, ctx.tenantId), eq(tasks.id, task.id)));
  }
}

/** 阶段已改期、取消或被他人先处理：候选过期，下一轮按最新队列状态恢复，不算错误。 */
function stale(error: unknown) {
  return error instanceof AppError && (error.status === 409 || error.status === 404);
}

/** 忙锁（lock_timeout，SQLSTATE 55P03）：别的事务正持有业务 / 阶段锁，跳过这一个候选，稍后重试。 */
function busy(error: unknown) {
  const code = (value: unknown) => (value as { code?: string } | undefined)?.code;
  return code(error) === '55P03' || code((error as { cause?: unknown } | undefined)?.cause) === '55P03';
}

/** 单个候选取业务 / 阶段锁的等待上限与整轮预算：定时器共享一个时点，准备步骤不能无限串行等锁拖住后面的步骤。 */
const LOCK_WAIT_MS = 1500;
const SLOT_BUDGET_MS = 30_000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 60 * 60_000;
const REMIND_RETRY_MS = 5 * 60_000;
type Job = 'launch' | 'remind';
type Outcome = 'ok' | 'busy' | 'failed';

/**
 * 记账：成功清零，失败 / 忙锁退避。状态持久化在阶段行上（多实例、重启后一致），不推进阶段 revision。
 * 发起（指数，1 分钟起，上限 1 小时）与催办（固定 5 分钟）各记各的列：发起失败不能挡住同阶段其他事项的催办。
 * 只有尝试标识仍然吻合才落笔（P2-5）：阶段版本变了（改期 / 取消 / 推进）或发起失败次数已被别的实例推进，
 * 这次记账即过期，整条 UPDATE 零行。阶段行正被别的事务持有时 SKIP LOCKED 不等锁，同样放弃本次记账；
 * 候选仍在队列里，下一轮重新读到最新状态再试，不靠进程内存挂账。
 */
async function recordOutcome(tx: Tx, attempt: Candidate, tenantId: string, job: Job, outcome: Outcome, at: Date) {
  const now = sql`${at.toISOString()}::timestamptz`;
  const seconds = (outcome === 'busy' ? RETRY_BASE_MS : RETRY_BASE_MS * 2) / 1000;
  const backoff = sql`prep_failures=prep_failures+1, prep_retry_at=${now} + make_interval(
    secs => LEAST(${RETRY_MAX_MS / 1000}::int, ${seconds}::int * power(2, LEAST(prep_failures, 6))::int))`;
  const remindAt = sql`${now} + make_interval(secs => ${REMIND_RETRY_MS / 1000})`;
  const scanned = job === 'launch' ? sql`prep_checked_at=${now},` : sql``;
  const sets =
    job === 'remind'
      ? sql`prep_remind_retry_at=${outcome === 'ok' ? sql`NULL` : remindAt}`
      : sql`${scanned} ${outcome === 'ok' ? sql`prep_failures=0, prep_retry_at=NULL` : backoff}`;
  const attemptIs = job === 'launch' ? sql`AND prep_failures=${attempt.failures}` : sql``;
  await tx.execute(sql`UPDATE onboarding_entry_cases SET ${sets} WHERE tenant_id=${tenantId} AND id IN (
    SELECT id FROM onboarding_entry_cases WHERE tenant_id=${tenantId} AND id=${attempt.caseId}::uuid
      AND prep_epoch=${attempt.epoch} ${attemptIs} FOR UPDATE SKIP LOCKED)`);
}

export async function runPreparationSlot(db: Db, clock: () => Date, onError: (error: unknown) => void) {
  const started = Date.now();
  for await (const tenant of activeTenants(db, null)) {
    const day = tenantLocalDate(clock(), tenant.timezone);
    const jobs = [
      {
        label: 'launch' as const,
        find: launchCandidates,
        // 到期事项发起失败（无办理人、规则歧义、范围变化）也退避，别每轮重试
        run: async (tx: Tx, ctx: EmploymentContext, ref: Candidate) =>
          (await startEntryPreparations(tx, ctx, ref, 'auto')).some((receipt) => receipt.status === 'failed'),
      },
      {
        label: 'remind' as const,
        find: remindCandidates,
        run: async (tx: Tx, ctx: EmploymentContext, ref: Candidate) => {
          await remindDueTasks(tx, ctx, ref, day);
          return false;
        },
      },
    ];
    for (const job of jobs) {
      const targets = await withTenant(db, tenant.id, (tx) => job.find(tx, tenant, clock()));
      for (const ref of targets) {
        if (Date.now() - started > SLOT_BUDGET_MS) return;
        const ctx: EmploymentContext = {
          tenantId: tenant.id,
          timezone: tenant.timezone,
          userId: SYSTEM_USER_ID,
          now: clock(),
          commandId: `be16-prep-${job.label}:${ref.caseId}:${day}`,
          expectedRevision: 0,
        };
        // 作业的成功 / 失败回执在作业事务内记账（同一阶段行锁下）；忙锁与抛错回滚后另开事务记账
        let recorded = false;
        let outcome: Outcome = 'busy';
        try {
          await withTenant(db, tenant.id, async (tx) => {
            await tx.execute(sql`SELECT set_config('lock_timeout', ${`${LOCK_WAIT_MS}ms`}, true)`);
            // 员工锁与 16a-7 调度口径一致：遇忙跳过，不排队等 HR 事务
            if (!(await tryLockEmployee(tx, tenant.id, ref.employeeId))) return;
            outcome = (await job.run(tx, ctx, ref)) ? 'failed' : 'ok';
            await recordOutcome(tx, ref, tenant.id, job.label, outcome, ctx.now);
            recorded = true;
          });
        } catch (error) {
          // 过期候选（改期 / 取消 / 被他人先处理）与忙锁都退避一段时间，让出窗口；其余错误按失败记账并上报
          const skip = stale(error) || busy(error);
          if (!skip) onError(new Error('准备事项定时作业事务未确认，下一轮按任务状态恢复'));
          outcome = skip ? 'busy' : 'failed';
          recorded = false;
        }
        if (!recorded)
          await withTenant(db, tenant.id, (tx) => recordOutcome(tx, ref, tenant.id, job.label, outcome, ctx.now)).catch(
            onError,
          );
      }
    }
  }
}
