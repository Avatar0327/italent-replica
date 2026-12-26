/**
 * R2-T08 §7.4 / §7.6A / §7.7 / §7.8：执行开始复核、逐组执行、失败分类与收尾。
 * 挂在任职定时生效的同一定时器上（activation-scheduler.ts runSlot），每刻遍历活跃租户；执行身份为系统用户。
 */
import { sql, withTenant, type Db, type Tx } from '@italent/db';
import { recordAudit } from '../../audit/record.js';
import { AppError } from '../../errors.js';
import { GROUP_CONSTRAINT_FAILED } from '../establishment/group-collector.js';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import { rowsOf, schedulerAwareContext } from '../approval/context.js';
import { notifyMessage } from '../approval/notifications.js';
import { latestInstanceOf } from '../approval/store.js';
import { activeTenants, type TenantRow } from '../employment/active-tenants.js';
import { codedError, monitoredSlot, type JobMonitor } from '../employment/slot-monitor.js';
import { lockOrganizationSettings } from '../org/locks.js';
import {
  executionGroupsOf,
  executionRefs,
  executionPartitions,
  groupScope,
  loadAdjustmentHead,
  loadExecutionItems,
  type AdjustmentHead,
  type ExecutionGroup,
  type ExecutionItem,
  type GroupExecutor,
  type GroupExecutors,
} from './execution-groups.js';
import { partTimeBaselineIssues, partTimeSources, sourceIds } from './part-time-items.js';
import { transferExecutors, resolveApplicantScope, type ApplicantScopeOf } from './executors/index.js';
import { applicantStartCheck, type ScopeAt } from './executors/applicant-scope.js';
import {
  claimOrgAdjustmentRunner,
  fenced,
  FencingLost,
  hasOpenExecution,
  pickAdjustment,
  PROCESS_HOLDER_TOKEN,
  releaseRunner,
  type RunnerLease,
} from './runner-lease.js';

export const MAX_GROUP_ATTEMPTS = 5;

export interface RunnerOptions {
  readonly holderToken?: string;
  readonly leaseMs?: number;
  /**
   * 各明细执行器；不传时用产品的执行器并做申请人单头范围复核。
   * 显式传入时只用所给的（测试替身），没有执行器的组按业务失败 EXECUTOR_NOT_AVAILABLE 记结果。
   */
  readonly executors?: GroupExecutors;
  /** 申请人数据范围来源（§6.3“执行”列）；默认权限引擎。 */
  readonly scopeOf?: ApplicantScopeOf;
  /** §7.6A 单头范围复核的测试替身；生产默认复核审批主体及全部所选组织。 */
  readonly subjectCheck?: (tx: Tx, adjustment: AdjustmentHead, at: ScopeAt) => Promise<boolean>;
  /**
   * 内部回调（只给定时槽的失败告警用）：可恢复失败的计次事务提交后调用，只带已登记的安全错误码，不带错误消息；
   * 遇忙 / fencing / 提交结果未知不调用。tenant 照常返回 stopped:'retry'，这里是唯一让该次失败进入监控的地方。
   */
  readonly onRecoverableFailure?: (code: string) => void;
  /** 测试钩子：抛错即模拟在该点崩溃。 */
  readonly hooks?: {
    readonly afterGroup?: (group: ExecutionGroup) => Promise<void> | void;
    /** 分页执行器每返回一次 'pending'（该步事务已提交）后调用；抛错即模拟步间崩溃（§7.5 杀点）。 */
    readonly afterStep?: (group: ExecutionGroup) => Promise<void> | void;
    readonly beforeFinalize?: (adjustmentId: string) => Promise<void> | void;
  };
}

export interface TenantRunResult {
  readonly claimed: boolean;
  readonly completed: readonly string[];
  /**
   * unconfirmed：分页中间页提交回执丢失且无法判定是否落库（F-409），本刻停在该页，下一刻按已落库的进度续跑。
   * busy：参与员工行锁被 HR 事务持有，本刻不等锁、不计失败，下一刻从同一组 / 页续跑。
   */
  readonly stopped?: 'fencing' | 'retry' | 'unconfirmed' | 'busy';
}

interface Run {
  readonly db: Db;
  readonly lease: RunnerLease;
  readonly tenant: TenantRow;
  readonly options: RunnerOptions;
  readonly executors: GroupExecutors;
  readonly subjectCheck?: RunnerOptions['subjectCheck'];
  readonly adjustment: AdjustmentHead;
  readonly commandId: string;
}

const failed = (reason: string, message: string) => ({ reason, message });
type Failure = ReturnType<typeof failed>;

export async function runOrgAdjustmentTenant(
  db: Db,
  tenant: TenantRow,
  clock: () => Date,
  options: RunnerOptions = {},
): Promise<TenantRunResult> {
  const lease = await claimOrgAdjustmentRunner(
    db,
    tenant.id,
    options.holderToken ?? PROCESS_HOLDER_TOKEN,
    clock,
    options.leaseMs,
  );
  if (!lease) return { claimed: false, completed: [] };
  const defaults = runnerDefaults(options);
  const completed: string[] = [];
  try {
    for (;;) {
      const picked = await fenced(db, lease, (tx) => pickAdjustment(tx, tenant.id, tenant.timezone, clock()));
      if (!picked) {
        await releaseRunner(db, lease);
        return { claimed: true, completed };
      }
      const adjustment = await withTenant(db, tenant.id, (tx) =>
        loadAdjustmentHead(tx, tenant.id, picked.adjustment_id),
      );
      const run = { db, lease, tenant, options, adjustment, ...defaults, commandId: `org-adjustment:${adjustment.id}` };
      await fenced(db, lease, (tx) => (picked.state === 'pending' ? start(tx, run) : audit(tx, run, 'takeover', {})));
      const progress = await runGroups(run);
      if (progress !== 'complete') return { claimed: true, completed, stopped: progress };
      await options.hooks?.beforeFinalize?.(adjustment.id);
      await fenced(db, lease, (tx) => finalize(tx, run));
      completed.push(adjustment.id);
    }
  } catch (error) {
    if (error instanceof FencingLost) return { claimed: true, completed, stopped: 'fencing' };
    throw error;
  }
}

/** 不传执行器是产品路径：执行开始复核申请人单头范围，随后按组执行（BE-11c-b）。 */
function runnerDefaults(options: RunnerOptions) {
  if (options.executors && !options.executors.transfer) {
    return { executors: options.executors, subjectCheck: options.subjectCheck };
  }
  const scopeOf = options.scopeOf ?? resolveApplicantScope;
  return {
    executors: options.executors ?? transferExecutors(scopeOf),
    subjectCheck: options.subjectCheck ?? applicantStartCheck(scopeOf),
  };
}

/** §7.6A：锁序 ⓪ → ③ 本单行 → ④ 组织设置；按当前树重算 S′，扩大的组记 SCOPE_CHANGED，暂停行 = 其余组 S′ 之并。 */
async function start(tx: Tx, run: Run) {
  const { tenantId } = run.lease;
  const { id, effectiveDate } = run.adjustment;
  await tx.execute(sql`SELECT id FROM org_adjustments WHERE tenant_id=${tenantId} AND id=${id}::uuid FOR UPDATE`);
  await lockOrganizationSettings(tx, tenantId);
  const at = { tenantId, timezone: run.tenant.timezone, now: run.lease.clock() };
  const allowed = (await run.subjectCheck?.(tx, run.adjustment, at)) ?? true;
  const items = await loadRunItems(tx, run);
  const scope = rowsOf<{ group_item_id: string; org_id: string }>(
    await tx.execute(sql`SELECT group_item_id, org_id FROM org_adjustment_scope_orgs
      WHERE tenant_id=${tenantId} AND adjustment_id=${id}::uuid`),
  );
  // DEC-1508：兼职基线与暂停范围共用一次读取，避免把原记录的变更误判为范围扩大。
  const parts = allowed ? items.filter((item) => item.adjustType === 'part_time') : [];
  const sources = await partTimeSources(tx, tenantId, sourceIds(parts), effectiveDate);
  const issues = await partTimeBaselineIssues(tx, tenantId, effectiveDate, parts, sources);
  const stale = new Map(issues.map((issue) => [issue.itemId, issue.message]));
  const paused = new Set<string>();
  for (const group of await executionGroupsOf(tx, tenantId, items, effectiveDate)) {
    if (!allowed) {
      await failGroup(tx, run, group, failed('APPLICANT_OUT_OF_SCOPE', '申请人已无权调整该组织'));
      continue;
    }
    const changed = group.lead.adjustType === 'part_time' && stale.get(group.id);
    if (changed) {
      await failGroup(tx, run, group, failed('BASELINE_CHANGED', changed));
      continue;
    }
    const approved = new Set(scope.filter((s) => s.group_item_id === group.id).map((s) => s.org_id));
    const actual = await groupScope(tx, tenantId, group, items, effectiveDate, sources);
    if (actual.some((orgId) => !approved.has(orgId)))
      await failGroup(tx, run, group, failed('SCOPE_CHANGED', '审批后涉及组织范围已扩大，请另起单据'));
    else actual.forEach((orgId) => paused.add(orgId));
  }
  for (const orgId of paused)
    await tx.execute(sql`INSERT INTO org_adjustment_pauses(tenant_id, org_id, adjustment_id)
      VALUES (${tenantId}, ${orgId}::uuid, ${id}::uuid)`);
  const now = run.lease.clock().toISOString();
  await tx.execute(sql`UPDATE org_adjustment_executions SET state='running', started_at=${now}
    WHERE tenant_id=${tenantId} AND adjustment_id=${id}::uuid`);
  await tx.execute(sql`UPDATE org_adjustments SET execution_status=3, revision=revision+1, updated_at=${now}
    WHERE tenant_id=${tenantId} AND id=${id}::uuid`);
  await tx.execute(sql`UPDATE org_adjustment_tenant_runners SET current_adjustment_id=${id}::uuid
    WHERE tenant_id=${tenantId}`);
  await audit(tx, run, 'started', { pausedOrgIds: [...paused].sort() });
}

/** 串行推进各组；'retry' 可恢复失败未满次数、'unconfirmed' 步间回执待确认、'busy' 员工锁被占：本刻停止，下一刻续同一组。 */
async function runGroups(run: Run): Promise<'complete' | 'retry' | 'unconfirmed' | 'busy'> {
  const { db, lease, adjustment } = run;
  const groups = await withTenant(db, lease.tenantId, async (tx) =>
    executionGroupsOf(tx, lease.tenantId, await loadRunItems(tx, run), adjustment.effectiveDate),
  );
  const results = new Map<string, number | null>();
  for (const group of groups) {
    if (group.items.every((item) => item.execPhase === 2)) {
      group.items.forEach((item) => results.set(item.id, item.executionResult));
      continue;
    }
    const outcome = await runGroup(run, group, results);
    if (outcome === 'retry' || outcome === 'unconfirmed' || outcome === 'busy') return outcome;
    // 执行器可先写逐行结果（EMPLOYMENT_PARTIAL = 2，§7.5），后续组的依赖判断以库内值为准，不能按 outcome 推成 1。
    for (const [id, result] of await storedResults(run, group)) results.set(id, result);
    await run.options.hooks?.afterGroup?.(group);
  }
  return 'complete';
}

async function runGroup(run: Run, group: ExecutionGroup, results: ReadonlyMap<string, number | null>) {
  const refs = group.items.flatMap(executionRefs);
  const external = refs.filter((ref): ref is string => !!ref && !group.items.some((item) => item.id === ref));
  if (external.some((ref) => results.get(ref) !== 1))
    return recordFailure(run, group, failed('DEPENDENCY_FAILED', '所依赖的同单明细未执行成功'));
  const executor = run.executors[group.lead.adjustType];
  if (!executor) return recordFailure(run, group, failed('EXECUTOR_NOT_AVAILABLE', '该类明细的执行器尚未接入'));
  for (;;) {
    const outcome = await attempt(run, group, executor);
    if (outcome !== 'pending') return outcome;
    await run.options.hooks?.afterStep?.(group);
  }
}

/**
 * 一步 = 一个 fenced 事务。组在本事务内重读（F-341）：上一步 'pending' 已推进 exec_phase / 游标，
 * 不能把领组时的快照再交给执行器；重读后各行已收尾（回执丢失后重入）则直接取已落库结果，不再调用执行器。
 */
async function attempt(run: Run, group: ExecutionGroup, executor: GroupExecutor) {
  // 本步事务回调跑完（执行器已返回）即记下 step.before：此后再抛错只可能来自提交，结果未知（F-409）。
  const step: { before?: string; busy?: boolean } = {};
  try {
    const execute = async (tx: Tx) => {
      const states = await groupStates(tx, run, group);
      const settled = settledResult(states, group);
      if (settled !== null) return settled === 1 ? ('done' as const) : ('failed' as const);
      const fresh = await reloadGroup(tx, run, group);
      const input = { tenantId: run.lease.tenantId, timezone: run.tenant.timezone, now: run.lease.clock() };
      const result = await executor(tx, {
        ...input,
        adjustment: run.adjustment,
        group: fresh,
        commandId: run.commandId,
      });
      if (result === 'done') await succeedGroup(tx, run, group);
      else if (result === 'pending') {
        // §7.5：T1 同事务完成生成调动并留下组织行的分页进度。T2 / T3 只续组织任职追加。
        if (fresh.lead.execPhase === 0)
          await succeedItems(
            tx,
            run,
            fresh.items.filter((item) => item.adjustType === 'transfer'),
          );
        // §7.7：连续失败次数随成功提交的页清零。
        await resetAttempts(tx, run, group);
      }
      step.before = progressMark(states);
      step.busy = result === 'busy';
      return result;
    };
    return await fenced(run.db, run.lease, execute, group.lead.adjustType === 1);
  } catch (error) {
    if (error instanceof FencingLost) throw error;
    // 遇忙时执行器没写过任何进度：提交回执丢失与否结果都是“本刻让出”，不能交给 confirmStep（进度没变会被判回滚而计次）
    if (step.busy) return 'busy' as const;
    if (step.before !== undefined) return confirmStep(run, group, step.before, error);
    if (error instanceof AppError && error.status < 500)
      return recordFailure(run, group, businessFailure(group, error));
    return recordRetry(run, group, error);
  }
}

const SHARED_FAILURE_REASONS = new Set([
  'APPLICANT_OUT_OF_SCOPE',
  'BASELINE_CHANGED',
  'ORG_ADJUSTMENT_BASELINE_CHANGED',
  'DEPENDENCY_FAILED',
  'ORG_EMPLOYMENT_PLAN_CHANGED',
  'EXECUTION_STATE_DIVERGED',
]);

function businessFailure(group: ExecutionGroup, error: AppError): Failure {
  const reason = (error.details as { reason?: string } | undefined)?.reason ?? error.code;
  // §5.8：组末最终层级约束失败的文案是固定常量（不含行内数据），组织行与调动行共享回执时也照实公布
  if (reason === GROUP_CONSTRAINT_FAILED) return failed(reason, error.message);
  if (group.lead.adjustType === 'transfer' || !group.items.some((item) => item.adjustType === 'transfer'))
    return failed(reason, error.message);

  // §4.5：组织行和调动行的可见范围不同，共享的失败回执只公布组级原因，不传播端口返回的行内数据。
  return failed(SHARED_FAILURE_REASONS.has(reason) ? reason : error.code, '组织调整执行组未完成');
}

async function resetAttempts(tx: Tx, run: Run, group: ExecutionGroup) {
  const now = run.lease.clock().toISOString();
  await tx.execute(sql`UPDATE org_adjustment_group_attempts SET attempts=0, updated_at=${now}
    WHERE tenant_id=${run.lease.tenantId} AND adjustment_id=${run.adjustment.id}::uuid
      AND group_item_id=${group.id}::uuid AND attempts>0`);
}

/**
 * 本步事务回调已跑完但提交抛错（回执丢失 / 提交失败，F-409）：按进度复读该步是否真的落库，不当作失败。
 * 页进度（游标、计数、exec_phase）与本页写入同一事务提交，所以进度指纹变了 = 该页已落库，按成功续跑；
 * 组已收尾则取已落库结果；指纹没变 = 提交已回滚，走既有计次重试；复读本身失败 = 无法判定，
 * 停在该页（'unconfirmed'），不计次、不记失败，下一刻重入时执行器按已落库的游标续跑，不会重复写页。
 */
async function confirmStep(run: Run, group: ExecutionGroup, before: string, error: unknown) {
  let verdict: 'done' | 'failed' | 'pending' | 'rolled-back';
  try {
    verdict = await fenced(run.db, run.lease, async (tx) => {
      const states = await groupStates(tx, run, group);
      const settled = settledResult(states, group);
      if (settled !== null) return settled === 1 ? 'done' : 'failed';
      return progressMark(states) === before ? 'rolled-back' : 'pending';
    });
  } catch (recheckError) {
    if (recheckError instanceof FencingLost) throw recheckError;
    return 'unconfirmed' as const;
  }
  return verdict === 'rolled-back' ? recordRetry(run, group, error) : verdict;
}

interface StoredItem {
  readonly id: string;
  readonly exec_phase: number;
  readonly execution_result: number | null;
  readonly mark: string;
}

function partitionFilter(run: Run, ids: readonly string[]) {
  return sql`tenant_id=${run.lease.tenantId} AND adjustment_id=${run.adjustment.id}::uuid
    AND id=ANY(${`{${ids.join(',')}}`}::uuid[])`;
}

async function groupStates(tx: Tx, run: Run, group: ExecutionGroup) {
  const queries = executionPartitions(group.items).map(
    ({ table, ids }) => sql`SELECT id, exec_phase, execution_result, md5(i::text) AS mark
      FROM ${table} i WHERE ${partitionFilter(run, ids)}`,
  );
  return rowsOf<StoredItem>(await tx.execute(sql`${sql.join(queries, sql` UNION ALL `)} ORDER BY id`));
}

/** 各分区执行列的行摘要：提交回执丢失时，比较全部组员的进度。 */
function progressMark(states: readonly StoredItem[]) {
  return states.map((row) => row.mark).join('|');
}

async function recordFailure(run: Run, group: ExecutionGroup, failure: Failure) {
  await fenced(run.db, run.lease, (tx) => failGroup(tx, run, group, failure));
  return 'failed' as const;
}

/**
 * §7.7 可恢复失败：独立短事务累计次数；满 5 次记 EXECUTION_ERROR 并继续后续组，保证暂停能解除。
 * 计次回执丢失时事务可能已落库：计次、写失败之前先在持有 fencing 的同一事务内复读组终态，已完成的结果保留。
 * 执行步自身的提交回执丢失不走这里（先经 confirmStep 判定，只有确认回滚才计次）。
 * 计满与失败收尾同一事务（F-353）：计次回执丢失时组要么未计、要么已终态，下一刻不会再执行第 6 次。
 */
async function recordRetry(run: Run, group: ExecutionGroup, error: unknown) {
  const { tenantId } = run.lease;
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  const counted = await fenced(run.db, run.lease, async (tx) => {
    const settled = settledResult(await groupStates(tx, run, group), group);
    if (settled !== null) return { settled };
    const [row] = rowsOf<{ attempts: number }>(
      await tx.execute(sql`INSERT INTO org_adjustment_group_attempts
          (tenant_id, adjustment_id, group_item_id, attempts, last_error, updated_at)
        VALUES (${tenantId}, ${run.adjustment.id}::uuid, ${group.id}::uuid, 1, ${message},
          ${run.lease.clock().toISOString()})
        ON CONFLICT (tenant_id, adjustment_id, group_item_id) DO UPDATE
          SET attempts=org_adjustment_group_attempts.attempts+1, last_error=EXCLUDED.last_error,
            updated_at=EXCLUDED.updated_at
        RETURNING attempts`),
    );
    await audit(tx, run, 'group.retry', { groupItemId: group.id, attempts: row!.attempts });
    if (row!.attempts >= MAX_GROUP_ATTEMPTS)
      await failGroup(tx, run, group, failed('EXECUTION_ERROR', '多次执行出错，已停止重试'));
    return { attempts: row!.attempts };
  });
  if ('settled' in counted) return counted.settled === 1 ? ('done' as const) : ('failed' as const);
  run.options.onRecoverableFailure?.('SERVICE_UNAVAILABLE'); // 计次已提交；未计满与第 5 次收尾都算本槽失败
  return counted.attempts < MAX_GROUP_ATTEMPTS ? ('retry' as const) : ('failed' as const);
}

async function storedResults(run: Run, group: ExecutionGroup) {
  const rows = await withTenant(run.db, run.lease.tenantId, (tx) => groupStates(tx, run, group));
  return rows.map((row) => [row.id, row.execution_result] as const);
}

function loadRunItems(tx: Tx, run: Run) {
  return loadExecutionItems(tx, run.lease.tenantId, run.adjustment.id, {
    includeTransfers: !!run.executors.transfer,
    includePartTimes: !!run.executors.part_time,
    includePositions: !!run.executors.position,
    includeEstablishments: !!run.executors.establishment,
  });
}

async function reloadGroup(tx: Tx, run: Run, group: ExecutionGroup): Promise<ExecutionGroup> {
  const byId = new Map((await loadRunItems(tx, run)).map((i) => [i.id, i]));
  const items = group.items.map((item) => byId.get(item.id) ?? item);
  return { id: group.id, lead: byId.get(group.lead.id) ?? group.lead, items };
}

/** 组内各行都已收尾（exec_phase=2）时取组首行的执行结果；否则 null。 */
function settledResult(rows: readonly StoredItem[], group: ExecutionGroup) {
  if (rows.length !== group.items.length || rows.some((row) => row.exec_phase !== 2)) return null;
  return rows.find((row) => row.id === group.id)?.execution_result ?? null;
}

async function succeedItems(tx: Tx, run: Run, items: readonly ExecutionItem[]) {
  for (const { table, ids } of executionPartitions(items))
    await tx.execute(sql`UPDATE ${table} SET execution_result=coalesce(execution_result, 1), exec_phase=2
      WHERE ${partitionFilter(run, ids)} AND exec_phase<>2`);
}

async function succeedGroup(tx: Tx, run: Run, group: ExecutionGroup) {
  // 执行器可先写逐行结果（如 EMPLOYMENT_PARTIAL，§7.5）；未写的行记成功。
  await succeedItems(tx, run, group.items);
  await audit(tx, run, 'group.succeeded', { groupItemId: group.id });
}

async function failGroup(tx: Tx, run: Run, group: ExecutionGroup, failure: Failure) {
  // 分页之后的失败只收尾未完成行；T1 同事务落库的生成调动已经执行。
  for (const { table, ids } of executionPartitions(group.items))
    await tx.execute(sql`UPDATE ${table} SET execution_result=2, exec_phase=2,
        execution_reason=${failure.reason}, execution_message=${failure.message}
      WHERE ${partitionFilter(run, ids)} AND exec_phase<>2`);
  await audit(tx, run, 'group.failed', { groupItemId: group.id, ...failure });
}

/** §7.8 收尾：N / M 按非暂存行计；删暂停、队列 done、站内消息通知申请人（模板 OrgAdjustmentExecuted）。 */
async function finalize(tx: Tx, run: Run) {
  const { tenantId, clock } = run.lease;
  const { id, createdBy } = run.adjustment;
  await tx.execute(sql`SELECT id FROM org_adjustments WHERE tenant_id=${tenantId} AND id=${id}::uuid FOR UPDATE`);
  await lockOrganizationSettings(tx, tenantId);
  const items = await loadRunItems(tx, run);
  const success = items.filter((item) => item.executionResult === 1).length;
  const failure = items.length - success;
  const now = clock();
  await tx.execute(sql`UPDATE org_adjustments SET execution_status=2, success_count=${success},
      failure_count=${failure}, execution_note=${`成功执行${success}个调整，失败${failure}个调整`},
      executed_at=${now.toISOString()}, revision=revision+1, updated_at=${now.toISOString()}
    WHERE tenant_id=${tenantId} AND id=${id}::uuid`);
  await tx.execute(sql`DELETE FROM org_adjustment_pauses WHERE tenant_id=${tenantId} AND adjustment_id=${id}::uuid`);
  await tx.execute(sql`UPDATE org_adjustment_executions SET state='done', finished_at=${now.toISOString()}
    WHERE tenant_id=${tenantId} AND adjustment_id=${id}::uuid`);
  await tx.execute(sql`UPDATE org_adjustment_tenant_runners SET current_adjustment_id=NULL
    WHERE tenant_id=${tenantId}`);
  await audit(tx, run, 'completed', { successCount: success, failureCount: failure });
  const instance = await latestInstanceOf(tx, tenantId, 'org_adjustment', id);
  // 审批接入（BE-10c）前没有实例：消息须挂在实例上，无实例时不发（结果文件“未决 / 假设”）。
  if (instance) {
    const ctx = { tenantId, userId: SYSTEM_USER_ID, timezone: 'UTC', now, commandId: run.commandId };
    await notifyMessage(tx, schedulerAwareContext({ ...ctx, expectedRevision: 0 }), instance, {
      recipientUserId: createdBy,
      templateCode: 'OrgAdjustmentExecuted',
    });
  }
}

async function audit(tx: Tx, run: Run, action: string, after: Record<string, unknown>) {
  await recordAudit(tx, {
    tenantId: run.lease.tenantId,
    actorUserId: null,
    action: `org-adjustment.execution.${action}`,
    objectType: 'org-adjustment',
    objectId: run.adjustment.id,
    before: null,
    after: { trigger: run.commandId, fencingNo: run.lease.fencingNo, ...after },
    commandId: run.commandId,
    occurredAt: run.lease.clock(),
  });
}

/**
 * 定时器每个时间槽调用一次（activation-scheduler.ts runSlot）；出错只上报，不影响其他租户与定时生效。
 * 失败按租户上报（5a-3b）：一个租户抛错后其余租户照常执行，也照常做成功清零。
 */
export async function runOrgAdjustmentSlot(
  db: Db,
  clock: () => Date,
  onError: (error: unknown) => void,
  options: RunnerOptions = {},
  deps: { readonly monitor?: JobMonitor; readonly slot?: number } = {},
): Promise<void> {
  await monitoredSlot(
    db,
    deps.monitor,
    'org-adjustment.execution',
    onError,
    async (fail) => {
      try {
        for await (const tenant of activeTenants(db, null)) {
          try {
            if (await hasOpenExecution(db, tenant.id)) {
              const onRecoverableFailure = (code: string) => fail(codedError(code), tenant.id);
              await runOrgAdjustmentTenant(db, tenant, clock, { ...options, onRecoverableFailure });
            }
          } catch (error) {
            fail(error, tenant.id);
          }
        }
      } catch (error) {
        fail(error);
      }
    },
    deps.slot,
  );
}
