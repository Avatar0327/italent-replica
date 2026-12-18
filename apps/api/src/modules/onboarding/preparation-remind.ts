/**
 * 准备事项的手动发起 / 催办与生产定时（R2-T01 §8；16a-3b1 手动、16a-3b2 定时）。
 * 通知只登记站内待发（pending）；重复调度由通知键去重，不多发。锁序与发起内核一致：员工 → 业务头 → 阶段 → 任务。
 */
import {
  and,
  connectionCode,
  eq,
  inArray,
  onboardingPreparationTasks as tasks,
  pgErrorCode,
  sql,
  withTenant,
  type Db,
  type Tx,
} from '@italent/db';
import { addDays, tenantLocalDate } from '@italent/domain';
import { AppError } from '../../errors.js';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import { activeTenants } from '../employment/active-tenants.js';
import { tagTenant, type SlotOutcome } from '../employment/slot-monitor.js';
import { resultFailure, rethrowTagged } from './tenant-tag.js';
import { lockPendingEntry } from '../employment/employee-status.js';
import { entryCaseContext } from '../employment/entry-case.js';
import { entryLifecyclePort, type EntryCaseWriteRef } from '../employment/onboarding-entry-port.js';
import { rowsOf } from '../employment/read-model.js';
import type { EmploymentContext } from '../employment/types.js';
import { tryLockEmployee } from './employee-try-lock.js';
import { currentConfigVersion } from './preparation-config.js';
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

/** 候选带着读到时的调度快照：阶段版本 + 本作业的尝试标识；认领时两者都得仍然吻合，否则说明别的实例已经处理过。 */
type Candidate = EntryCaseWriteRef & { epoch: number; attempt: number };
type TenantRef = { id: string; timezone: string };

const BATCH_SIZE = 100;
const FIRST_PAGE = '00000000-0000-0000-0000-000000000000';
const candidateColumns = (attempt: string) => sql`c.id AS "caseId", c.revision AS "caseRevision",
  c.employee_id AS "employeeId", b.id AS "businessId", b.revision AS "businessRevision",
  c.prep_epoch AS epoch, ${sql.raw(`c.${attempt}`)} AS attempt`;

/**
 * 候选 = 已到期的预定任务 + 待重试 / 待扫描的待入职阶段（首次发起、已办 / 已关闭后补发都在内，按事项判断欠缺）。
 * 扫描时刻和退避时间存在阶段行上（prep_checked_at / prep_retry_at），改期 / 恢复 / 编辑换代时清零（resetPreparationSchedule）。
 * 重试到期的阶段不看扫描标记；退避为空时，租户业务日换了、或配置版本与扫描时记下的不同也重新入选：
 * 版本在配置锁下单调推进，不比墙钟时间戳，同一毫秒保存、先取时间后提交的配置请求都不会漏（P2-1）。
 * 窗口按阶段 id 分页：after 之后取 100 个，跳过（忙锁 / 没抢到）的候选不会永远占着窗口，调用方顺着游标往后翻（P2-2）。
 */
async function launchCandidates(tx: Tx, tenant: TenantRef, now: Date, after: string) {
  const day = tenantLocalDate(now, tenant.timezone);
  const tenantId = tenant.id;
  const due = await listDuePreparations(tx, tenantId, day, BATCH_SIZE, after, now);
  const fresh = rowsOf<Candidate>(
    await tx.execute(sql`
    SELECT ${candidateColumns('prep_launch_attempt')}
    FROM onboarding_entry_cases c
    JOIN employment_business_objects b ON b.tenant_id=c.tenant_id AND b.id=c.current_business_id
    WHERE c.tenant_id=${tenantId} AND c.state='pending' AND c.id>${after}::uuid AND (
      c.prep_retry_at<=${now.toISOString()}::timestamptz OR (c.prep_retry_at IS NULL AND (
        c.prep_checked_at IS NULL OR (c.prep_checked_at AT TIME ZONE ${tenant.timezone})::date<>${day}::date
        OR c.prep_config_seen IS DISTINCT FROM ${currentConfigVersion(tenantId)})))
    ORDER BY c.id LIMIT ${BATCH_SIZE}
  `),
  );
  // 两路各取自己最小的 100 个，合并后再取最小的 100 个，才是整体按 id 的下一页
  const merged = [...new Map([...due, ...fresh].map((row) => [row.caseId, row])).values()];
  return merged.sort((a, b) => (a.caseId < b.caseId ? -1 : 1)).slice(0, BATCH_SIZE);
}

async function remindCandidates(tx: Tx, tenant: TenantRef, now: Date, after: string) {
  const [tenantId, day] = [tenant.id, tenantLocalDate(now, tenant.timezone)];
  return rowsOf<Candidate>(
    await tx.execute(sql`
    SELECT DISTINCT ${candidateColumns('prep_remind_attempt')}
    FROM onboarding_preparation_tasks t
    JOIN onboarding_entry_cases c ON c.tenant_id=t.tenant_id AND c.id=t.case_id
    JOIN employment_business_objects b ON b.tenant_id=c.tenant_id AND b.id=c.current_business_id
    WHERE t.tenant_id=${tenantId} AND t.status='open' AND t.next_remind_on<=${day}::date
      AND c.state='pending' AND t.case_revision=c.revision AND c.id>${after}::uuid
      AND (c.prep_remind_retry_at IS NULL OR c.prep_remind_retry_at<=${now.toISOString()}::timestamptz)
    ORDER BY c.id LIMIT ${BATCH_SIZE}
  `),
  );
}

/**
 * 到期自动催办：每任务每个租户业务日一次（自动日键 `day:`）。催办后 nextRemindOn 推进到下一业务日，
 * 到入职日（含）为止，之后清空；不动任务版本，避免打断办理人的 If-Match。
 */
async function remindDueTasks(tx: Tx, ctx: EmploymentContext, ref: Candidate) {
  // 截止判断、day 键与 nextRemindOn 推进都用持锁后的同一个业务时间：循环开头取的业务日可能已跨午夜（P2-4）
  const day = tenantLocalDate(ctx.now, ctx.timezone);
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

const DISCONNECTED_SQL_STATES = new Set(['08006', '25P03', '57P01', '57P02', '57P05']);

function disconnected(error: unknown) {
  const driverCode = connectionCode(error);
  // 只有驱动错误码或明确终止会话的 SQLSTATE 能证明连接失效。
  return (driverCode && driverCode !== 'CONNECTION_LOST') || DISCONNECTED_SQL_STATES.has(pgErrorCode(error) ?? '');
}

function waitForConnectionClose(): Promise<never> {
  // F-618：postgres.js 会独立拒绝外层事务（由外层 catch 记日志）。让已断开的回调停在这里，
  // 否则回调结束会让驱动尝试向已关闭的 socket 发 COMMIT / ROLLBACK（含保存点）。
  return new Promise(() => undefined);
}

/** 单个候选取业务 / 阶段锁的等待上限与整轮预算：定时器共享一个时点，准备步骤不能无限串行等锁拖住后面的步骤。 */
const LOCK_WAIT_MS = 1500;
const SLOT_BUDGET_MS = 30_000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 60 * 60_000;
const REMIND_RETRY_MS = 5 * 60_000;
type Job = 'launch' | 'remind';
type Outcome = 'ok' | 'busy' | 'failed';

const ATTEMPT = {
  launch: { attempt: 'prep_launch_attempt', retry: 'prep_retry_at' },
  remind: { attempt: 'prep_remind_attempt', retry: 'prep_remind_retry_at' },
} as const;

/**
 * 认领（P2-2）：在作业事务内、持员工锁时，凭候选快照把本作业的尝试标识 +1，同时在行锁下复核阶段版本、
 * 待办状态与退避：别的实例已处理过（标识变了）、阶段已改期 / 取消、退避未到期，都认领不到。
 * 阶段行正被别的事务持有时 SKIP LOCKED 不等锁，也算认领不到；这两种都是“没抢到作业”，作业根本没执行，
 * 不记账、不丢任何结果，候选仍在队列里。标识只增不减、不随退避清零，所以旧快照永远认领不到新状态。
 */
async function claim(tx: Tx, tenantId: string, job: Job, ref: Candidate, at: Date) {
  const [attempt, retry] = [sql.raw(ATTEMPT[job].attempt), sql.raw(ATTEMPT[job].retry)];
  const rows = await tx.execute(sql`UPDATE onboarding_entry_cases SET ${attempt}=${attempt}+1
    WHERE tenant_id=${tenantId} AND id IN (
      SELECT id FROM onboarding_entry_cases WHERE tenant_id=${tenantId} AND id=${ref.caseId}::uuid
        AND state='pending' AND prep_epoch=${ref.epoch} AND ${attempt}=${ref.attempt}
        AND (${retry} IS NULL OR ${retry}<=${at.toISOString()}::timestamptz) FOR UPDATE SKIP LOCKED)
    RETURNING id`);
  return rowsOf(rows).length > 0;
}

/**
 * 记账：成功清零，失败 / 忙锁退避。状态持久化在阶段行上（多实例、重启后一致），不推进阶段 revision。
 * 发起（指数，1 分钟起，上限 1 小时）与催办（固定 5 分钟）各记各的列：发起失败不能挡住同阶段其他事项的催办。
 * 认领与记账同在一个事务、同一把阶段行锁下完成：作业失败只回滚作业所在的保存点，结果随事务一起提交，
 * 不存在“作业已执行、回执却因行忙被丢弃”的空档；会话被杀则整个事务回滚，没有任何痕迹，下一轮照常续跑。
 */
async function recordOutcome(tx: Tx, ref: Candidate, tenantId: string, job: Job, outcome: Outcome, at: Date) {
  const now = sql`${at.toISOString()}::timestamptz`;
  const seconds = (outcome === 'busy' ? RETRY_BASE_MS : RETRY_BASE_MS * 2) / 1000;
  const backoff = sql`prep_failures=prep_failures+1, prep_retry_at=${now} + make_interval(
    secs => LEAST(${RETRY_MAX_MS / 1000}::int, ${seconds}::int * power(2, LEAST(prep_failures, 6))::int))`;
  const remindAt = sql`${now} + make_interval(secs => ${REMIND_RETRY_MS / 1000})`;
  // 发起成功时作业已持准备配置共享锁到事务结束，这里读到的版本就是作业实际看到的配置版本
  const seen = outcome === 'ok' ? sql`prep_config_seen=${currentConfigVersion(tenantId)},` : sql``;
  const scanned = job === 'launch' ? sql`prep_checked_at=${now}, ${seen}` : sql``;
  const sets =
    job === 'remind'
      ? sql`prep_remind_retry_at=${outcome === 'ok' ? sql`NULL` : remindAt}`
      : sql`${scanned} ${outcome === 'ok' ? sql`prep_failures=0, prep_retry_at=NULL` : backoff}`;
  await tx.execute(sql`UPDATE onboarding_entry_cases SET ${sets}
    WHERE tenant_id=${tenantId} AND id=${ref.caseId}::uuid`);
}

export async function runPreparationSlot(
  db: Db,
  clock: () => Date,
  onError: (error: unknown) => void,
  report?: (error: unknown) => void,
): Promise<SlotOutcome> {
  const started = Date.now();
  for await (const tenant of activeTenants(db, null)) {
    const jobs = [
      {
        label: 'launch' as const,
        find: launchCandidates,
        // 到期事项发起失败（无办理人、规则歧义、范围变化）也退避，别每轮重试
        run: async (tx: Tx, ctx: EmploymentContext, ref: Candidate) => {
          const receipts = await startEntryPreparations(tx, ctx, ref, 'auto');
          return receipts.flatMap((receipt) => (receipt.status === 'failed' ? [receipt.code] : []))[0];
        },
      },
      {
        label: 'remind' as const,
        find: remindCandidates,
        run: async (tx: Tx, ctx: EmploymentContext, ref: Candidate) => {
          await remindDueTasks(tx, ctx, ref);
          return undefined;
        },
      },
    ];
    for (const job of jobs) {
      // 按阶段 id 顺着游标翻页：跳过（忙锁 / 没抢到）的候选不记账，但游标越过它们，窗口外的候选本轮就能处理（P2-2）
      let after = FIRST_PAGE;
      for (;;) {
        const targets = await withTenant(db, tenant.id, (tx) => job.find(tx, tenant, clock(), after)).catch(
          rethrowTagged(tenant.id),
        );
        if (targets.length === 0) break;
        after = targets[targets.length - 1]!.caseId;
        for (const ref of targets) {
          if (Date.now() - started > SLOT_BUDGET_MS) return 'partial'; // 后面的租户没处理到，不做成功清零（DEC-1294④）
          try {
            let failedCode: string | undefined; // 发起回执 failed：事务提交后再向监控登记
            await withTenant(db, tenant.id, async (tx) => {
              await tx.execute(sql`SELECT set_config('lock_timeout', ${`${LOCK_WAIT_MS}ms`}, true)`);
              // 员工锁与 16a-7 调度口径一致：遇忙跳过，不排队等 HR 事务；认领不到同样跳过（没抢到作业，不记账）
              if (!(await tryLockEmployee(tx, tenant.id, ref.employeeId))) return;
              // 业务时间在持锁后取：等锁期间可能已跨午夜，认领、作业与记账共用这一个时间
              const now = clock();
              const ctx: EmploymentContext = {
                tenantId: tenant.id,
                timezone: tenant.timezone,
                userId: SYSTEM_USER_ID,
                now,
                commandId: `be16-prep-${job.label}:${ref.caseId}:${tenantLocalDate(now, tenant.timezone)}`,
                expectedRevision: 0,
              };
              if (!(await claim(tx, tenant.id, job.label, ref, ctx.now))) return;
              let outcome: Outcome = 'ok';
              try {
                const failed = await tx.transaction((savepoint) =>
                  job.run(savepoint, ctx, ref).catch((error: unknown) => {
                    if (disconnected(error)) return waitForConnectionClose();
                    throw error;
                  }),
                );
                outcome = failed ? 'failed' : 'ok';
                failedCode = failed;
              } catch (error) {
                if (disconnected(error)) return waitForConnectionClose();
                // 过期候选（改期 / 取消 / 被他人先处理）与忙锁退避一段时间让出窗口；其余错误按失败记账并上报
                outcome = stale(error) || busy(error) ? 'busy' : 'failed';
                if (outcome === 'failed')
                  onError(tagTenant(new Error('准备事项定时作业事务未确认，下一轮按任务状态恢复'), tenant.id));
              }
              await recordOutcome(tx, ref, tenant.id, job.label, outcome, ctx.now);
            });
            if (failedCode) report?.(resultFailure(failedCode, tenant.id));
          } catch (error) {
            // 事务本身没能提交（会话被终止、连接断开等）：认领与结果一并回滚，下一轮原样续跑
            onError(tagTenant(error, tenant.id));
          }
        }
      }
    }
  }
}
