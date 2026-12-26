import { runCollectionCreationSlot } from '../onboarding/collection-jobs.js';
import type { Authorizer } from '../../authorization.js';
import {
  runIntegrationProcessReceiptSlot,
  runIntegrationReceiptSlot,
} from '../onboarding/integration-process-receipts.js';
import { runPreparationSlot } from '../onboarding/preparation-remind.js';
import { isResultFailure } from '../onboarding/tenant-tag.js';
import { runIntegrationOpeningSlot } from '../onboarding/integration-task-scheduler.js';
import { runMaterialReminderSlot } from '../onboarding/material-work-reminders.js';
import { runWelcomeLetterSlot } from '../onboarding/welcome-jobs.js';
import { dueEntryCaseEmployees, finishDueEntryCases } from './entry-case.js';
import { dueHandoverCandidates, readDueHandoverEnabled, runDueHandovers } from './exit-handover-launch.js';
import { plannedEffectiveDate } from './timeline.js';
import { lockTransferParticipants } from './transfer-locks.js';
import { pendingActivationState, STALE_DEPARTED_FAILURE } from './activation-store.js';
import { completionCandidates, remindCompletion } from '../transfer/completion.js';
/**
 * 定时生效调度（R1-T08，`08` §12 / §16；REQ-TRF-004）。按各租户时区判定业务日（DEC-056，事件时间存 UTC），
 * 把到期的「审批通过」申请经 activate 端口落地。原站 W-013 观察到生效日 01:15 由系统执行；这里每个间隔扫描一次，
 * 跨过租户本地午夜后的第一次运行即落地，保证生效日当天业务开始前完成。
 * - 只经平台路径触发：遍历租户读平台表，落地时逐员工切到租户路径（withTenant + RLS），租户接口上没有触发入口；
 * - 多实例：每名员工一个事务，按 UUID 升序尝试锁完整员工闭包，首个忙行即退让，锁内重读状态，不重复生效。
 * - 兼职联动（PT-7）：开始日已到的待执行“是否部门负责人 / 新增下属”随员工事务一并办理，已办结的不重复；
 * - 有界：每个租户每次最多处理 limit 名员工，返回续跑游标；运维补跑同样经此入口（平台命令 ID 幂等、平台审计留痕）。
 */
import {
  findPlatformCommandResult,
  isUuid,
  runPlatformCommand,
  sql,
  type Db,
  type PlatformCommandMeta,
  type Tx,
  withTenant,
} from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { AppError, logErrorCode } from '../../errors.js';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import { activateDueBusinesses } from './activation-service.js';
import { activeTenants, type TenantRow } from './active-tenants.js';
import { runAutoAssessmentSlot } from './auto-assessment-scheduler.js';
import { runAutoRegularizationSlot } from './auto-regularization-scheduler.js';
import { runRetirementSlot } from './retirement-scheduler.js';
import { runOrgAdjustmentSlot } from '../org-adjustment/execution-runner.js';
import { EmploymentError } from './errors.js';
import { createJobFailureMonitor } from '../../job-failure-alert.js';
import { codedError, monitoredSlot, tagTenant, type JobMonitor, type SlotOutcome } from './slot-monitor.js';
import { dueLinkageEmployees, runDuePartTimeLinkage } from './part-time/linkage.js';
import { rowsOf } from './record-store.js';
import type { EmploymentContext } from './types.js';
import { drainExitAccounts, startExitAccountScheduler } from './exit-account-worker.js';
import type { ImportKindRegistry } from './import-kind.js';
import { startExitImportScheduler } from './exit-import-worker.js';
import { runDueExitDutyTransfers } from './exit-duty-due.js';
import { runDueMenuDutyTransfers, runErrorCode, type DutyTransferRun } from '../duty-transfer/scheduler.js';

const RUN_OPERATION = 'employment.activation.run';
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

export interface EmploymentActivationRunInput {
  /** 只跑一个租户；缺省遍历全部启用中的租户。 */
  readonly tenantId?: string;
  /** 上一次运行返回的续跑游标（须同时指定租户）。 */
  readonly cursor?: string;
  readonly limit?: number;
}

export interface EmploymentActivationRun {
  readonly tenantId: string;
  readonly businessDate: string;
  readonly ranAt: string;
  readonly activated: string[];
  readonly failed: string[];
  readonly suspended: string[];
  /** 被其他实例或 HR 重试持有、本次跳过的员工数。 */
  readonly skippedLocked: number;
  /** 存储 / 依赖不可用等非业务错误：不记失败，下次运行重试。 */
  readonly errors: { readonly employeeId: string; readonly code: string }[];
  readonly nextCursor: string | null;
  /** R2-T09a：本租户职责转交菜单到期执行的汇总（F-408④）。 */
  readonly dutyTransfer?: DutyTransferRun;
}

export interface EmploymentActivationRunResult {
  readonly runs: EmploymentActivationRun[];
}

function normalize(input: EmploymentActivationRunInput) {
  const limit = input.limit ?? DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT)
    throw new AppError('VALIDATION_FAILED', `单次处理量须为 1～${MAX_LIMIT}`);
  if (input.tenantId !== undefined && !isUuid(input.tenantId))
    throw new AppError('VALIDATION_FAILED', '租户标识必须是 UUID');
  if (input.cursor !== undefined && (!input.tenantId || !isUuid(input.cursor)))
    throw new AppError('VALIDATION_FAILED', '续跑游标须为员工 UUID，且须指定租户');
  return { tenantId: input.tenantId ?? null, cursor: input.cursor ?? null, limit };
}

/** 运维 / 调度入口。clock 只由进程注入（测试替身），不接受调用方传入“现在”，避免提前落地未来业务。 */
export async function runEmploymentActivations(
  db: Db,
  meta: PlatformCommandMeta,
  input: EmploymentActivationRunInput = {},
  options: { readonly clock?: () => Date } = {},
): Promise<EmploymentActivationRunResult> {
  const normalized = normalize(input);
  const replay = await findPlatformCommandResult<EmploymentActivationRunResult>(db, meta, RUN_OPERATION, normalized);
  if (replay) return replay.value;
  const now = (options.clock ?? (() => new Date()))();
  const runs: EmploymentActivationRun[] = [];
  for await (const tenant of activeTenants(db, normalized.tenantId)) {
    try {
      const run = await sweepTenant(db, meta, tenant, now, normalized);
      await drainExitAccounts(db, tenant.id, now);
      // R2-T09a：职责转交菜单指定日期到期执行（F-408④）；在任职生效之后，离职当天生效的人先落地再转交
      runs.push({ ...run, dutyTransfer: await dueDutyTransfers(db, tenant, now, meta.commandId) });
    } catch (error) {
      throw tagTenant(error, tenant.id); // 供失败告警归属到租户；异常本身不变
    }
  }
  const result: EmploymentActivationRunResult = { runs };
  return runPlatformCommand(db, meta, RUN_OPERATION, normalized, async (ctx) => {
    await ctx.auditPlatform({
      action: RUN_OPERATION,
      objectType: 'employment-activation-run',
      objectId: meta.commandId,
      before: null,
      after: {
        ranAt: now.toISOString(),
        tenants: runs.length,
        activated: runs.reduce((sum, run) => sum + run.activated.length, 0),
        failed: runs.reduce((sum, run) => sum + run.failed.length, 0),
        suspended: runs.reduce((sum, run) => sum + run.suspended.length, 0),
        errors: runs.reduce((sum, run) => sum + run.errors.length, 0),
      },
    });
    return result;
  });
}

/** 单租户这一步出错不中断整轮（第 2 轮 P3-1）：记在该租户结果上，下轮重试。 */
async function dueDutyTransfers(db: Db, tenant: TenantRow, now: Date, commandId: string): Promise<DutyTransferRun> {
  const guarded = async (run: () => Promise<DutyTransferRun>): Promise<DutyTransferRun> => {
    try {
      return await run();
    } catch (error) {
      return { completed: 0, failed: 0, skippedLocked: 0, errors: [{ employeeId: null, code: runErrorCode(error) }] };
    }
  };
  // 菜单指定日期 + 离职 / 退休指定日期（R2-T09b DT-R3）两条各自兜底，汇总成同一份结果
  const menu = await guarded(() => runDueMenuDutyTransfers(db, tenant, now, commandId));
  const exits = await guarded(() => runDueExitDutyTransfers(db, tenant, now, commandId));
  return {
    completed: menu.completed + exits.completed,
    failed: menu.failed + exits.failed,
    skippedLocked: menu.skippedLocked + exits.skippedLocked,
    errors: [...menu.errors, ...exits.errors],
  };
}

async function sweepTenant(
  db: Db,
  meta: PlatformCommandMeta,
  tenant: TenantRow,
  now: Date,
  input: ReturnType<typeof normalize>,
): Promise<EmploymentActivationRun> {
  const businessDate = tenantLocalDate(now, tenant.timezone);
  const candidates = await withTenant(db, tenant.id, (tx) =>
    dueEmployees(tx, tenant.id, businessDate, input.cursor, input.limit + 1, now, tenant.timezone),
  );
  const batch = candidates.slice(0, input.limit);
  const run = { activated: [] as string[], failed: [] as string[], suspended: [] as string[], skippedLocked: 0 };
  const errors: EmploymentActivationRun['errors'] = [];
  const ctx: EmploymentContext = {
    tenantId: tenant.id,
    tenantName: tenant.name,
    userId: SYSTEM_USER_ID,
    timezone: tenant.timezone,
    now,
    commandId: meta.commandId,
    expectedRevision: 0,
  };
  for (const employeeId of batch) {
    try {
      const outcome = await withTenant(db, tenant.id, async (tx) => {
        const lock = await lockTransferParticipants(tx, ctx, employeeId, [], {
          skipLocked: true,
          lockBusinessHeads: true,
        });
        if (lock !== 'acquired') return lock;
        // 交接与离职生效彼此独立：生效失败也不推迟已到期交接（DM-R12）。
        await runDueHandovers(tx, ctx, employeeId);
        const outcome = await activateDueBusinesses(tx, ctx, employeeId, 'scheduler');
        await finishDueEntryCases(tx, ctx, employeeId, businessDate);
        await remindCompletion(tx, ctx, employeeId);
        // PT-7（兼职设计 §4.8）：开始日已到的兼职“是否部门负责人 / 新增下属”联动，与调动联动同一员工事务、同一闭包锁
        await runDuePartTimeLinkage(tx, ctx, employeeId);
        return outcome;
      });
      if (outcome === 'busy') run.skippedLocked += 1;
      if (typeof outcome === 'string') continue; // busy 已计数；missing 没有可办理的对象，不当作被锁（F-238）
      run.activated.push(...outcome.activated);
      run.failed.push(...outcome.failed);
      run.suspended.push(...outcome.suspended);
    } catch (error) {
      // 整名员工回滚、不记失败；仍在候选里，下一次运行重试（DEC-052 可重试，结果未知不伪造失败记录）。
      const code = error instanceof AppError || error instanceof EmploymentError ? error.code : 'INTERNAL_ERROR';
      errors.push({ employeeId, code });
    }
  }
  const nextCursor = candidates.length > input.limit ? batch.at(-1)! : null;
  return { tenantId: tenant.id, businessDate, ranAt: now.toISOString(), ...run, errors, nextCursor };
}

/**
 * 有事可做的员工：有到期的审批通过申请，且它不是“失败待 HR 重试”，也不是“挂起且所等前序仍失败未修正”。
 * 只从审批通过的状态事件出发（部分索引），再确认它仍是该业务的最新状态。
 * 前序在审批当场生效时没有尝试行，NULL 不等于失败，不能挡住 DEC-677 的自动续办。
 */
async function dueEmployees(
  tx: Tx,
  tenantId: string,
  businessDate: string,
  cursor: string | null,
  limit: number,
  now: Date,
  timezone: string,
): Promise<string[]> {
  const handoverEnabled = await readDueHandoverEnabled(tx, tenantId);
  const rows = rowsOf<{ employeeId: string }>(
    await tx.execute(sql`
    SELECT DISTINCT b.employee_id::text AS "employeeId" FROM employment_business_objects b
    JOIN LATERAL (SELECT mode, kind, effective_date FROM employment_payload_versions p
      WHERE p.tenant_id=b.tenant_id AND p.business_id=b.id ORDER BY p.version_no DESC LIMIT 1) p ON true
    JOIN LATERAL (SELECT state FROM employment_state_events s
      WHERE s.tenant_id=b.tenant_id AND s.business_id=b.id ORDER BY s.event_no DESC LIMIT 1) s ON true
    LEFT JOIN LATERAL (SELECT outcome, blocked_by_business_id FROM employment_activation_attempts a
      WHERE a.tenant_id=b.tenant_id AND a.business_id=b.id AND NOT ${STALE_DEPARTED_FAILURE}
      ORDER BY a.attempt_no DESC LIMIT 1) a ON true
    WHERE b.tenant_id=${tenantId} AND ${pendingActivationState(timezone)}
      AND ${plannedEffectiveDate(tenantId, sql`b.id`, sql`p.effective_date`)}<=${businessDate}::date
      AND (${cursor}::uuid IS NULL OR b.employee_id>${cursor}::uuid)
      AND (a.outcome IS NULL OR a.outcome='replanned' OR (a.outcome='suspended' AND NOT (
        (SELECT x.state FROM employment_state_events x WHERE x.tenant_id=b.tenant_id
          AND x.business_id=a.blocked_by_business_id ORDER BY x.event_no DESC LIMIT 1) IN ('approved','effective')
        AND COALESCE((SELECT y.outcome FROM employment_activation_attempts y WHERE y.tenant_id=b.tenant_id
          AND y.business_id=a.blocked_by_business_id ORDER BY y.attempt_no DESC LIMIT 1) = 'failed', false))))
    UNION SELECT "employeeId"::text FROM (${completionCandidates({
      tenantId,
      timezone,
      now,
      userId: SYSTEM_USER_ID,
      commandId: '',
      expectedRevision: 0,
    })}) c
      WHERE (${cursor}::uuid IS NULL OR c."employeeId">${cursor}::uuid)
    UNION SELECT "employeeId" FROM (${dueLinkageEmployees(tenantId, businessDate)}) l
      WHERE (${cursor}::uuid IS NULL OR l."employeeId"::uuid>${cursor}::uuid)
    UNION SELECT "employeeId" FROM (${dueHandoverCandidates(tenantId, businessDate)}) h
      WHERE ${handoverEnabled} AND (${cursor}::uuid IS NULL OR h."employeeId"::uuid>${cursor}::uuid)
    UNION ${dueEntryCaseEmployees(tenantId, businessDate, cursor)}
    ORDER BY 1 LIMIT ${limit}
  `),
  );
  return rows.map((row) => row.employeeId);
}

export interface EmploymentActivationScheduler {
  stop(): Promise<void>;
}

/**
 * 进程内调度：每个间隔对全部启用租户运行一次。同一时间槽的命令 ID 相同，多实例同槽只有一个结果登记，
 * 其余重放或在员工锁上跳过；同一进程内上一轮未结束时不叠加新一轮。
 */
export function startEmploymentActivationScheduler(
  db: Db,
  options: {
    readonly intervalMs?: number;
    readonly clock?: () => Date;
    readonly onError?: (error: unknown) => void;
    readonly imports?: ImportKindRegistry;
    readonly integrationAuthorize?: Authorizer;
    readonly monitor?: JobMonitor;
    /** 测试替身：替换定时生效入口。 */
    readonly run?: typeof runEmploymentActivations;
  } = {},
): EmploymentActivationScheduler {
  const intervalMs = options.intervalMs ?? 5 * 60_000;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000)
    throw new RangeError('定时生效间隔须为不小于 1000 的毫秒数');
  const clock = options.clock ?? (() => new Date());
  const onError = options.onError ?? logErrorCode;
  const monitor = options.monitor ?? createJobFailureMonitor(db);
  let running: Promise<void> | null = null;
  const tick = () => {
    if (running) return;
    const slot = Math.floor(clock().getTime() / intervalMs) * intervalMs;
    running = runSlot(db, slot, { clock, onError, monitor, run: options.run }, options.integrationAuthorize)
      .catch(onError)
      .finally(() => {
        running = null;
      });
  };
  const accounts = startExitAccountScheduler(db, { clock, onError, intervalMs, monitor });
  const imports = startExitImportScheduler(db, { clock, onError, intervalMs, monitor, registry: options.imports });
  const timer = setInterval(tick, intervalMs);
  tick();
  return {
    async stop() {
      clearInterval(timer);
      await running;
      await accounts.stop();
      await imports.stop();
    },
  };
}

interface SlotDeps {
  readonly clock: () => Date;
  readonly onError: (error: unknown) => void;
  readonly monitor: JobMonitor;
  readonly run?: typeof runEmploymentActivations;
}

async function runSlot(db: Db, slot: number, deps: SlotDeps, integrationAuthorize?: Authorizer): Promise<void> {
  const { clock, onError, monitor } = deps;
  const activate = deps.run ?? runEmploymentActivations;
  // 失败上报按租户逐个来：只取 run.errors / 职责转交错误里的错误码，不把整份结果（含员工 ID）写进错误消息。
  await monitoredSlot(
    db,
    monitor,
    'employment.activation',
    onError,
    async (fail) => {
      const report = (run: EmploymentActivationRun | undefined) => {
        const first = run?.errors[0] ?? run?.dutyTransfer?.errors[0];
        if (run && first) fail(codedError(first.code), run.tenantId);
      };
      const first = await activate(db, { actorUserId: null, commandId: `emp-act:${slot}` }, {}, { clock });
      // 先把首次返回里全部租户的结果上报，再逐租户翻页：某租户续页抛错时，其他租户已产生的失败不能漏报
      for (const run of first.runs) report(run);
      for (const run of first.runs) {
        let cursor = run.nextCursor;
        while (cursor) {
          const meta = { actorUserId: null, commandId: `emp-act:${slot}:${cursor}` };
          const next = await activate(db, meta, { tenantId: run.tenantId, cursor }, { clock }).catch(
            (error: unknown) => {
              throw tagTenant(error, run.tenantId); // 续页中途失败也归到这个租户
            },
          );
          report(next.runs[0]);
          cursor = next.runs[0]?.nextCursor ?? null;
        }
      }
    },
    slot,
  );
  // BE-15a（DEC-539①）：自动转正的每日批次挂在同一定时器上，落地之后再发起；各租户按本地时点自行判断当天是否已跑
  await runAutoRegularizationSlot(db, slot, clock, onError, { monitor });
  // BE-15b2（DEC-539①）：自动发起考核的每日批次接在自动转正之后（先转正，再按入职天数发起考核）
  await runAutoAssessmentSlot(db, slot, clock, onError, { monitor });
  // BE-5c2（R2-T04 §9.2）：预计退休日期 / 弹性范围的每日批次，预计日期先于弹性范围
  await runRetirementSlot(db, slot, clock, onError, { monitor });
  // BE-11a（R2-T08 §7.2）：已排期的组织调整按租户串行执行，同一定时器、同一时间槽
  await runOrgAdjustmentSlot(db, clock, onError, {}, { monitor, slot });
  // DEC-1294：onboarding 的七个槽各用固定任务名经 monitoredSlot 上报，租户归属由各槽自己用 tagTenant 标记
  // 带上时间槽号：同槽多个实例的重复失败只登记一次（DEC-1300）。作业结果失败只给监控，不走原 onError
  const quiet = (error: unknown) => void (isResultFailure(error) || onError(error));
  const watched = (job: string, body: (fail: (error: unknown) => void) => Promise<SlotOutcome>) =>
    monitoredSlot(db, monitor, job, quiet, async (fail) => body(fail), slot);
  await watched('onboarding.collection-creation', (fail) => runCollectionCreationSlot(db, clock, fail, fail));
  // BE-16 16a-7（R2-T01 §8）：欢迎信作业，接在采集创建之后
  await watched('onboarding.welcome-letter', (fail) => runWelcomeLetterSlot(db, clock, fail));
  // BE-16 16a-3b2（R2-T01 §8）：准备事项定时发起与自动催办，接在欢迎信之后
  await watched('onboarding.preparation', (fail) => runPreparationSlot(db, clock, fail, fail));
  await watched('onboarding.integration-opening', (fail) => runIntegrationOpeningSlot(db, clock, fail));
  await watched('onboarding.integration-receipt', (fail) =>
    runIntegrationReceiptSlot(db, clock, fail, integrationAuthorize),
  );
  await watched('onboarding.integration-process-receipt', (fail) =>
    runIntegrationProcessReceiptSlot(db, clock, fail, integrationAuthorize),
  );
  await watched('onboarding.material-reminder', (fail) => runMaterialReminderSlot(db, clock, fail));
}
