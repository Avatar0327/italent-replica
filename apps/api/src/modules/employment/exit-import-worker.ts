/**
 * F-493 历史离职人员导入执行器（设计 §4.2）：提交只落批次与明细，这里在提交后唤醒，逐行执行。
 * 一行一个租户事务（成功即提交、失败整行回滚）：业务拒绝记为该行 failed；系统故障（非业务错误、5xx、锁超时、
 * 唯一键撞车）中止本轮，批次留在 running 并写 last_error，租约到期后由下一次唤醒或调度器接管（S3b）。
 * S3b：调度器（唤醒丢失的补偿 + 到期清理）、尝试次数上限（连续 5 次后 failed）、领到批次后的提交者权限复核。
 * S3c：收尾事务内给提交人发一条完成站内通知（只在 running → 终态的那一次，重复调度不重发）。
 * 本文件不做：错误文件 / 模板 / 原文件下载（exit-import-file.ts 与路由，S3c / S3d）。
 */
import { exitImportRows, isIsolatedTestDb, sql, withTenant, type Db, type Tx } from '@italent/db';
import {
  EXIT_IMPORT_FINISHED_CLEAN_TEMPLATE,
  EXIT_IMPORT_FINISHED_TEMPLATE,
  EXIT_IMPORT_MAX_ATTEMPTS,
  tenantLocalDate,
} from '@italent/domain';
import { asUuid, advisoryLock } from '../../advisory-lock.js';
import type { Authorizer } from '../../authorization.js';
import { recordOperationLog } from '../../audit/record.js';
import { AppError } from '../../errors.js';
import { lockTenantInitGateShared } from '../../tenant-init-gate.js';
import { notifyMessage } from '../approval/notifications.js';
import { lockOrganizationSettings } from '../org/locks.js';
import { createPermissionAuthorizer } from '../permission/authorizer.js';
import { activeTenants, type TenantRow } from './active-tenants.js';
import { monitoredSlot, type JobMonitor } from './slot-monitor.js';
import {
  profileFormatErrors,
  profilePatch,
  rowErrorOf,
  writeImportRow,
  type ImportBatchRef,
} from './exit-import-row.js';
import { submitterStillAllowed } from './exit-import-recheck.js';
import { findDepartment, resolveImportRow, type ResolvedImportRow } from './exit-import-resolve.js';
import { emailKey, type ImportRowInput, type RowError } from './exit-import-shape.js';
import { ImportKindRegistry, type ImportKindHandler } from './import-kind.js';
import { handlerSteps, LEASE, RETAIN, type BatchSteps, type Closing } from './import-worker.js';
import { rowsOf } from './record-store.js';
import type { EmploymentContext } from './types.js';
import { and, asc, eq } from 'drizzle-orm';

const PAGE = 50;

export interface ExitImportTestHooks {
  /** 领到批次后、处理第一行前；rejected 即中止该租户本轮。 */
  readonly beforeBatch?: () => Promise<void>;
  /** 每行事务开始前。 */
  readonly beforeRow?: (rowNo: number) => Promise<void>;
  /** 返回 Error 时本行按系统故障处理（回滚并中止本轮）。 */
  readonly failRow?: (rowNo: number) => Error | undefined;
}

interface State {
  hooks: ExitImportTestHooks;
  clock: () => Date;
  /** 执行期复核提交者权限用的授权器：唤醒时随请求带入；调度器路径（没有请求）退回按库建的权限授权器。 */
  authorize?: Authorizer;
  loops: Map<string, Promise<void>>;
  again: Set<string>;
}
const states = new WeakMap<Db, State>();
const authorizerOf = (db: Db, state: State): Authorizer =>
  (state.authorize ??= createPermissionAuthorizer(db, undefined, () => state.clock()));
const stateOf = (db: Db): State => {
  let state = states.get(db);
  if (!state) states.set(db, (state = { hooks: {}, clock: () => new Date(), loops: new Map(), again: new Set() }));
  return state;
};

/** 测试挂钩只允许装在隔离测试库上；`{}` 清除。 */
export function installExitImportTestHooks(db: Db, hooks: ExitImportTestHooks): void {
  if (!isIsolatedTestDb(db)) throw new Error('导入执行器的测试挂钩只能装在隔离测试库上');
  stateOf(db).hooks = hooks;
}

/**
 * 提交后唤醒：setImmediate 起一个单飞循环（同租户同一时刻只有一个），不阻塞调用方。
 * clock / authorize 随唤醒带入：请求用的时钟就是执行器判“今天”的时钟，请求用的授权器就是执行期复核用的授权器。
 */
export function wakeExitImports(db: Db, tenantId: string, clock?: () => Date, authorize?: Authorizer): void {
  const state = stateOf(db);
  if (clock) state.clock = clock;
  if (authorize) state.authorize = authorize;
  setImmediate(() => void startLoop(db, tenantId, 'exit', () => drainExitImports(db, tenantId)));
}

/** F-645：通用批次的唤醒；同租户单飞与离职各占一条，互不阻塞。 */
export function wakeImports(db: Db, tenantId: string, registry: ImportKindRegistry): void {
  setImmediate(() => void startLoop(db, tenantId, 'import', () => drainImports(db, tenantId, registry)));
}

function startLoop(db: Db, tenantId: string, lane: 'exit' | 'import', drain: () => Promise<unknown>) {
  const state = stateOf(db);
  const key = lane === 'exit' ? tenantId : `import:${tenantId}`;
  const running = state.loops.get(key);
  if (running) {
    state.again.add(key); // 运行中又来了新批次：当前循环收尾后再扫一遍
    return running;
  }
  const loop = (async () => {
    try {
      do {
        state.again.delete(key);
        await drain();
      } while (state.again.has(key));
    } catch (error) {
      console.error(
        JSON.stringify({
          type: lane === 'exit' ? 'employment.exit-import.wake-failed' : 'employment.import.wake-failed',
          tenantId,
          category: error instanceof AppError ? error.code : 'SYSTEM_ERROR',
        }),
      );
    } finally {
      state.loops.delete(key);
    }
  })();
  state.loops.set(key, loop);
  return loop;
}

/** 测试用：等所有唤醒出来的循环（含运行中又被追加的一轮）都结束。 */
export async function exitImportIdle(db: Db): Promise<void> {
  const state = stateOf(db);
  // setImmediate 还没触发时 loops 为空：让出一轮事件循环再看
  await new Promise<void>((resolve) => setImmediate(resolve));
  while (state.loops.size) await Promise.all([...state.loops.values()]);
}

interface ClaimedBatch extends ImportBatchRef {
  readonly kind: string;
  readonly attempts: number;
}

/** 处理一个租户里所有可领的批次（queued，或租约已过期的 running）；返回处理的批次数。 */
export async function drainExitImports(db: Db, tenantId: string): Promise<{ batches: number }> {
  const state = stateOf(db);
  let batches = 0;
  for await (const tenant of activeTenants(db, tenantId)) {
    for (;;) {
      const batch = await claim(db, tenant.id, ['exit']);
      if (!batch) break;
      batches += 1;
      await runBatch(db, state, tenant, batch);
    }
  }
  return { batches };
}

/** F-645 §9.1：通用 worker 只领已注册的非离职 kind；未注册 kind 不领，状态、尝试次数、租约都不动。 */
export async function drainImports(db: Db, tenantId: string | null, registry: ImportKindRegistry) {
  const kinds = registry.kinds().filter((kind) => kind !== 'exit');
  let batches = 0;
  if (!kinds.length) return { batches };
  for await (const tenant of activeTenants(db, tenantId)) {
    for (;;) {
      const batch = await claim(db, tenant.id, kinds);
      if (!batch) break;
      batches += 1;
      await runImportBatch(db, tenant.id, batch, handlerSteps(db, tenant.id, batch, registry.get(batch.kind)));
    }
  }
  return { batches };
}

/** 领取结果带 kind：离职 worker 传 ['exit']，通用 worker 传注册表里的 kind。 */
async function claim(db: Db, tenantId: string, kinds: readonly string[]): Promise<ClaimedBatch | null> {
  const among = `{${kinds.join(',')}}`;
  const [row] = await withTenant(db, tenantId, async (tx) =>
    rowsOf<{ id: string; kind: string; submitted_by: string; attempts: number }>(
      await tx.execute(sql`UPDATE exit_import_batches SET status='running', lease_until=now() + ${LEASE},
        attempts=attempts+1, started_at=COALESCE(started_at, now()), revision=revision+1
        WHERE tenant_id=${tenantId} AND id=(SELECT id FROM exit_import_batches WHERE tenant_id=${tenantId}
          AND kind = ANY(${among}::text[]) AND (status='queued' OR (status='running' AND lease_until < now()))
          ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING id::text, kind, submitted_by::text, attempts`),
    ),
  );
  return row ? { id: row.id, kind: row.kind, submittedBy: row.submitted_by, attempts: row.attempts } : null;
}

/** 离职走 runImportBatch 的薄包装：行仍在 exit_import_rows，复核、逐行、收尾（日志 + 通知）与测试挂钩不变。 */
function runBatch(db: Db, state: State, tenant: TenantRow, batch: ClaimedBatch): Promise<void> {
  return runImportBatch(db, tenant.id, batch, {
    beforeBatch: () => state.hooks.beforeBatch?.(),
    hasPending: () => hasPendingRows(db, tenant.id, batch.id),
    allowed: () => submitterStillAllowed(db, tenant, batch.id, batch.submittedBy, authorizerOf(db, state), state.clock),
    async runPage() {
      const pending = await pendingRows(db, tenant.id, batch.id);
      for (const record of pending) await processRow(db, state, tenant, batch, record);
      return pending.length > 0;
    },
    finish: (closing) => finish(db, tenant, batch, state.clock(), closing),
  });
}

/** F-645 §9.1 执行循环（租约、尝试上限、复核、逐单元、系统故障、终态），按批次 kind 参数化，各 kind 只提供步骤。 */
export async function runImportBatch(db: Db, tenantId: string, batch: ClaimedBatch, steps: BatchSteps) {
  // 领到时尝试次数已超上限：进程在第 5 次中途崩溃、没机会走到下面的终态分支；仍有剩余工作就不再处理任何行（防崩溃循环）。
  // 已无 pending 行（最后一行已提交、只差收尾事务）则按正常完成收尾，不记失败（设计 §6.2 恢复表）
  if (batch.attempts > EXIT_IMPORT_MAX_ATTEMPTS) {
    if (await steps.hasPending()) return failTerminally(batch, steps, 'ATTEMPTS_EXCEEDED');
    return steps.finish();
  }
  try {
    await steps.beforeBatch?.();
    // 复核放在领到批次之后、第一行之前：提交后被撤权的人，剩余行一律 SUBMITTER_FORBIDDEN、零写入（设计 §6.3）
    if (!(await steps.allowed()))
      return await steps.finish({ pending: { column: null, reason: 'SUBMITTER_FORBIDDEN' } });
    for (let more = true; more;) more = await steps.runPage();
    await steps.finish();
  } catch (error) {
    // 第 5 次仍是系统故障：批次终态 failed，不再抛出（否则调度器每轮都会重新领它）；终态写不进去才按普通故障处理
    if (batch.attempts >= EXIT_IMPORT_MAX_ATTEMPTS && (await terminalFailure(batch, steps, error))) return;
    await recordFailure(db, tenantId, batch, error);
    throw error;
  }
}

const reasonOf = (error: unknown) =>
  error instanceof AppError ? error.code : error instanceof Error ? error.name : 'SYSTEM_ERROR';

async function terminalFailure(batch: ClaimedBatch, steps: BatchSteps, error: unknown) {
  try {
    await failTerminally(batch, steps, reasonOf(error));
    return true;
  } catch {
    return false;
  }
}

/** 终态 failed：剩余 pending 行各记一条 SYSTEM_ERROR，其余收尾与 completed 相同（计数、结束时间、15 天保留期等）。 */
async function failTerminally(batch: ClaimedBatch, steps: BatchSteps, reason: string) {
  await steps.finish({ pending: { column: null, reason: 'SYSTEM_ERROR' }, failed: reason });
  const type = batch.kind === 'exit' ? 'employment.exit-import.batch-failed' : 'employment.import.batch-failed';
  console.error(JSON.stringify({ type, code: 'SYSTEM_ERROR' }));
}

async function hasPendingRows(db: Db, tenantId: string, batchId: string): Promise<boolean> {
  return (await pendingRows(db, tenantId, batchId)).length > 0;
}

async function pendingRows(db: Db, tenantId: string, batchId: string): Promise<ImportRowInput[]> {
  return withTenant(db, tenantId, async (tx) => {
    const rows = await tx
      .select()
      .from(exitImportRows)
      .where(
        and(
          eq(exitImportRows.tenantId, tenantId),
          eq(exitImportRows.batchId, batchId),
          eq(exitImportRows.status, 'pending'),
        ),
      )
      .orderBy(asc(exitImportRows.rowNo))
      .limit(PAGE);
    return rows as unknown as ImportRowInput[];
  });
}

/** 系统故障：批次留在 running，写下原因，租约缩到 1 分钟让下一次唤醒尽快接管；写不进去也不掩盖原错误。 */
async function recordFailure(db: Db, tenantId: string, batch: ClaimedBatch, error: unknown): Promise<void> {
  const reason = reasonOf(error);
  try {
    await withTenant(db, tenantId, (tx) =>
      tx.execute(sql`UPDATE exit_import_batches SET last_error=${reason}, lease_until=now() + interval '1 minute'
        WHERE tenant_id=${tenantId} AND id=${batch.id}::uuid AND kind=${batch.kind} AND status='running'
          AND attempts=${batch.attempts}`),
    );
  } catch {
    // 租约本来就会过期，这里只是让接管更快
  }
}

// ---- 一行 ---------------------------------------------------------------------------------------------

type Outcome = {
  readonly errors: readonly RowError[];
  readonly written?: { employeeId: string; exitBusinessId: string };
};

async function processRow(
  db: Db,
  state: State,
  tenant: TenantRow,
  batch: ClaimedBatch,
  row: ImportRowInput,
): Promise<void> {
  await state.hooks.beforeRow?.(row.rowNo);
  const now = state.clock();
  try {
    await withTenant(db, tenant.id, async (tx) => {
      await lockTenantInitGateShared(tx, tenant.id);
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      const failure = state.hooks.failRow?.(row.rowNo);
      if (failure) throw failure;
      await runRow(tx, tenant, batch, row, now);
    });
  } catch (error) {
    // 业务拒绝（4xx）：整行已回滚，另开事务登记失败；其余视为系统故障交给调用方中止本轮
    if (!(error instanceof AppError) || error.status >= 500) throw error;
    await markFailed(db, tenant.id, batch.id, row.rowNo, [rowErrorOf(error)]);
  }
}

async function runRow(tx: Tx, tenant: TenantRow, batch: ClaimedBatch, row: ImportRowInput, now: Date): Promise<void> {
  const [current] = rowsOf<{ status: string }>(
    await tx.execute(sql`SELECT status FROM exit_import_rows WHERE tenant_id=${tenant.id}
      AND batch_id=${batch.id}::uuid AND row_no=${row.rowNo} FOR UPDATE`),
  );
  if (current?.status !== 'pending') return; // 别的执行者已处理（租约被接管后的旧执行者）
  // 同邮箱的并发导入串行：先取邮箱锁，再判 a 类（锁序：邮箱 → 组织设置 → 编制，设计 §4.2）
  await advisoryLock(tx, asUuid(tenant.id), `:exit-import-email:${emailKey(row.email!)}`);
  const verdict = await judge(tx, tenant, row, now);
  if (verdict.errors.length) return settle(tx, tenant.id, batch.id, row.rowNo, 'failed', verdict);
  await lockOrganizationSettings(tx, tenant.id);
  const ctx: EmploymentContext = {
    tenantId: tenant.id,
    userId: batch.submittedBy,
    timezone: tenant.timezone,
    now,
    commandId: `exit-import:${batch.id}:${row.rowNo}`,
    expectedRevision: 0,
  };
  const resolved = verdict.resolved!;
  const done = await writeImportRow(tx, ctx, batch, row, resolved);
  // 成功行与本行写入同事务续租（设计 §6.2 第 5 步）：长批次持续处理期间不会被另一执行者当作过期接管
  await tx.execute(sql`UPDATE exit_import_batches SET lease_until=now() + ${LEASE}
    WHERE tenant_id=${tenant.id} AND id=${batch.id}::uuid AND kind='exit' AND status='running'`);
  const errors: RowError[] = done.loginAssigned ? [] : [{ column: 'C', reason: 'LOGIN_TAKEN' }];
  await settle(tx, tenant.id, batch.id, row.rowNo, errors.length ? 'created_with_error' : 'succeeded', {
    errors,
    written: { employeeId: done.employeeId, exitBusinessId: done.exitBusinessId },
  });
}

/** 判定顺序（设计 §3.3）：a 类（邮箱已是员工）→ 引用与字典 → 区间 → 档案格式；前一步有错不进下一步。 */
async function judge(
  tx: Tx,
  tenant: TenantRow,
  row: ImportRowInput,
  now: Date,
): Promise<{ errors: readonly RowError[]; resolved?: ResolvedImportRow }> {
  if (await emailInEmployee(tx, tenant.id, emailKey(row.email!)))
    return { errors: [{ column: 'C', reason: 'EMAIL_IN_EMPLOYEE' }] };
  const verdict = await resolveImportRow(tx, tenant.id, row, tenantLocalDate(now, tenant.timezone));
  if (verdict.errors.length) return { errors: verdict.errors };
  const formats = profileFormatErrors(profilePatch(row));
  if (formats.length) return { errors: formats };
  return verdict;
}

/** 只认员工档案“电子邮件”的最新版本（备用邮箱、工作邮箱不算，DEC-834①）。 */
async function emailInEmployee(tx: Tx, tenantId: string, email: string): Promise<boolean> {
  const found = rowsOf(
    await tx.execute(sql`SELECT 1 FROM personnel_employee_versions v WHERE v.tenant_id=${tenantId}
      AND lower(btrim(v.email))=${email}
      AND v.revision=(SELECT max(o.revision) FROM personnel_employee_versions o
        WHERE o.tenant_id=v.tenant_id AND o.employee_id=v.employee_id) LIMIT 1`),
  );
  return found.length > 0;
}

async function settle(
  tx: Tx,
  tenantId: string,
  batchId: string,
  rowNo: number,
  status: 'succeeded' | 'created_with_error' | 'failed',
  outcome: Outcome,
): Promise<void> {
  await tx.execute(sql`UPDATE exit_import_rows SET status=${status}, errors=${JSON.stringify(outcome.errors)}::jsonb,
    employee_id=${outcome.written?.employeeId ?? null}::uuid,
    exit_business_id=${outcome.written?.exitBusinessId ?? null}::uuid, updated_at=now()
    WHERE tenant_id=${tenantId} AND batch_id=${batchId}::uuid AND row_no=${rowNo}`);
}

async function markFailed(db: Db, tenantId: string, batchId: string, rowNo: number, errors: readonly RowError[]) {
  await withTenant(db, tenantId, (tx) =>
    tx.execute(sql`UPDATE exit_import_rows SET status='failed', errors=${JSON.stringify(errors)}::jsonb,
      updated_at=now() WHERE tenant_id=${tenantId} AND batch_id=${batchId}::uuid AND row_no=${rowNo}
      AND status='pending'`),
  );
}

// ---- 收尾 ---------------------------------------------------------------------------------------------

/**
 * 汇总计数、置 completed / failed、写一条导入操作日志，同一事务；租约已被别的执行者接管（status 不再是 running）
 * 则什么都不写。有 closing.pending 时，先在同一事务里锁住本次领取的批次行再改 pending 行，避免旧执行者误伤新执行者的行。
 */
async function finish(db: Db, tenant: TenantRow, batch: ClaimedBatch, now: Date, closing: Closing = {}): Promise<void> {
  await withTenant(db, tenant.id, async (tx) => {
    if (closing.pending) {
      const [owned] = rowsOf<{ id: string }>(
        await tx.execute(sql`SELECT id FROM exit_import_batches WHERE tenant_id=${tenant.id}
          AND id=${batch.id}::uuid AND kind='exit' AND status='running' AND attempts=${batch.attempts} FOR UPDATE`),
      );
      if (!owned) return;
      const errors = JSON.stringify([closing.pending]);
      await tx.execute(sql`UPDATE exit_import_rows SET status='failed', errors=${errors}::jsonb,
        updated_at=now() WHERE tenant_id=${tenant.id} AND batch_id=${batch.id}::uuid AND status='pending'`);
    }
    const rows = rowsOf<{
      row_no: number;
      status: string;
      employee_id: string | null;
      exit_business_id: string | null;
      department_code: string | null;
      errors: readonly RowError[];
    }>(
      await tx.execute(sql`SELECT row_no, status, employee_id::text, exit_business_id::text, department_code, errors
        FROM exit_import_rows WHERE tenant_id=${tenant.id} AND batch_id=${batch.id}::uuid ORDER BY row_no`),
    );
    const created = rows.filter((r) => r.status === 'succeeded' || r.status === 'created_with_error').length;
    const errorRows = rows.filter((r) => r.status === 'failed' || r.status === 'created_with_error').length;
    const errorCount = rows.reduce((sum, r) => sum + r.errors.length, 0);
    const [closed] = rowsOf<{ id: string }>(
      await tx.execute(sql`UPDATE exit_import_batches SET status=${closing.failed ? 'failed' : 'completed'},
        created_count=${created}, error_row_count=${errorRows}, error_count=${errorCount}, finished_at=now(),
        expires_at=now() + ${RETAIN}, lease_until=NULL, last_error=${closing.failed ?? null}, revision=revision+1
        WHERE tenant_id=${tenant.id} AND id=${batch.id}::uuid AND kind='exit' AND status='running' RETURNING id`),
    );
    if (!closed) return;
    const orgOf = departmentResolver(tx, tenant.id);
    // rowIndex = 按行号升序的 0 起序号；items 与 errorReport 共用（设计 §10.3）
    const items = [];
    for (const [rowIndex, r] of rows.entries())
      items.push({
        rowIndex,
        outcome: r.status === 'succeeded' ? ('succeeded' as const) : ('failed' as const),
        objectId: r.exit_business_id,
        employeeId: r.employee_id,
        orgId: await orgOf(r.department_code),
      });
    // 每个 errors 元素一条（带原因码），而不是每个错误行一条
    const errorReport = rows.flatMap((r, rowIndex) =>
      r.status === 'succeeded'
        ? []
        : r.errors.map((error) => ({
            rowIndex,
            errorCode: r.status === 'failed' ? 'EXIT_IMPORT_ROW_FAILED' : 'EXIT_IMPORT_CREATED_WITH_ERROR',
            reason: error.reason,
          })),
    );
    await recordOperationLog(tx, {
      tenantId: tenant.id,
      actorUserId: batch.submittedBy,
      behavior: 'import',
      objectType: 'exit-import',
      objectId: batch.id,
      successCount: rows.filter((r) => r.status === 'succeeded').length,
      failureCount: errorRows,
      errorReport: errorReport.length ? errorReport : null,
      items,
      commandId: `exit-import:${batch.id}`,
      occurredAt: now,
    });
    await notifySubmitter(tx, tenant, batch, errorCount, now);
  });
}

/** 文件名进通知前去掉控制字符（渲染器不处理；展示端按纯文本显示）。 */
// eslint-disable-next-line no-control-regex
const stripControl = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');

/**
 * 完成通知（设计 §8.1、§10.3）：收件人只有提交人；有错误用 exit_import_finished，否则 exit_import_finished_clean。
 * 发送人显示名在登记时快照进 payload（senderName），之后改名不回溯；提交人已停用 / 退出租户时 notifyMessage 自己跳过。
 * 挂在批次上（businessType exit_import_batch），不伪造审批实例。
 */
async function notifySubmitter(tx: Tx, tenant: TenantRow, batch: ClaimedBatch, errorCount: number, now: Date) {
  const [info] = rowsOf<{ file_name: string; display_name: string | null }>(
    await tx.execute(sql`SELECT b.file_name,
        (SELECT a.display_name FROM tenant_member_accounts(ARRAY[b.submitted_by]) a LIMIT 1) AS display_name
      FROM exit_import_batches b WHERE b.kind='exit' AND b.tenant_id=${tenant.id} AND b.id=${batch.id}::uuid`),
  );
  if (!info) return;
  await notifyMessage(
    tx,
    {
      tenantId: tenant.id,
      userId: batch.submittedBy,
      timezone: tenant.timezone,
      now,
      commandId: `exit-import:${batch.id}`,
      expectedRevision: 0,
    },
    { businessType: 'exit_import_batch', businessId: batch.id },
    {
      recipientUserId: batch.submittedBy,
      templateCode: errorCount >= 1 ? EXIT_IMPORT_FINISHED_TEMPLATE : EXIT_IMPORT_FINISHED_CLEAN_TEMPLATE,
      payload: {
        fileName: stripControl(info.file_name ?? ''),
        errors: String(errorCount),
        senderName: info.display_name ?? '',
      },
    },
  );
}

/** 部门编码 → 组织 ID，仅在唯一解析时给出（同批多行同编码只查一次）；解析不到 / 有歧义为 null。 */
function departmentResolver(tx: Tx, tenantId: string) {
  const cache = new Map<string, string | null>();
  return async (code: string | null): Promise<string | null> => {
    if (code === null) return null;
    if (!cache.has(code)) {
      const found = await findDepartment(tx, tenantId, code);
      cache.set(code, 'id' in found ? found.id : null);
    }
    return cache.get(code)!;
  };
}

// ---- 调度与清理（S3b，设计 §6.2、§8.3） ---------------------------------------------------------------------

/** 到期清理要置空的原始列（B～Z，共 25 个）：错误清单、计数和人员 / 业务引用保留。 */
const RAW_COLUMNS = [
  'name',
  'email',
  'department_code',
  'entry_date',
  'position_name',
  'post_name',
  'level_name',
  'work_date',
  'place',
  'id_number',
  'mobile_phone',
  'personal_email',
  'gender',
  'birthday',
  'nation',
  'political_status',
  'household_address',
  'regist_address',
  'school',
  'major',
  'last_work_date',
  'exit_type_name',
  'exit_reason_name',
  'whereabouts_name',
  'exit_note',
  'place_region_code',
  'native_region_code',
] as const;
const PURGE_BATCHES = 20;

// F-645 §9.1 离职保留原执行器，只把原始列清理接入分派。
const exitPurge: Pick<ImportKindHandler, 'purge'> = {
  async purge(tx, tenantId, batchIds) {
    const cleared = sql.join(
      RAW_COLUMNS.map((column) => sql`${sql.identifier(column)}=NULL`),
      sql`, `,
    );
    const ids = `{${batchIds.join(',')}}`;
    await tx.execute(sql`UPDATE exit_import_rows SET ${cleared}, updated_at=now()
      WHERE tenant_id=${tenantId} AND batch_id=ANY(${ids}::uuid[])`);
  },
};

export function purgeExpiredExitImports(db: Db, tenantId: string): Promise<number> {
  return purgeExpiredImports(db, tenantId, new ImportKindRegistry());
}

/** 只锁可处理的批次，避免未注册种类占满限额。清理和标记同事务，失败一起回滚。 */
export async function purgeExpiredImports(db: Db, tenantId: string, registry: ImportKindRegistry): Promise<number> {
  const kinds = ['exit', ...registry.kinds()].map((kind) => sql`${kind}`);
  return withTenant(db, tenantId, async (tx) => {
    const batches = rowsOf<{ id: string; kind: string }>(
      await tx.execute(sql`SELECT id::text, kind FROM exit_import_batches WHERE tenant_id=${tenantId}
        AND kind IN (${sql.join(kinds, sql`, `)})
        AND expires_at < now() AND purged_at IS NULL ORDER BY expires_at, id LIMIT ${PURGE_BATCHES}
        FOR UPDATE SKIP LOCKED`),
    );
    if (!batches.length) return 0;
    const groups = new Map<string, string[]>();
    for (const { kind, id } of batches) {
      const group = groups.get(kind);
      if (group) group.push(id);
      else groups.set(kind, [id]);
    }
    for (const [kind, ids] of groups) {
      const handler = kind === 'exit' ? exitPurge : registry.get(kind);
      await handler.purge(tx, tenantId, ids);
    }
    const ids = `{${batches.map((b) => b.id).join(',')}}`;
    await tx.execute(sql`UPDATE exit_import_batches SET purged_at=now(), revision=revision+1
      WHERE tenant_id=${tenantId} AND id=ANY(${ids}::uuid[])`);
    return batches.length;
  });
}

/**
 * 进程内调度，仿 startExitAccountScheduler：每个间隔对全部启用租户先补偿执行（唤醒丢失、租约过期、重启后遗留的
 * queued / running 批次）再清理到期明细；同一进程里上一轮未结束时不叠加。每个租户的执行与清理各自 try/catch，
 * 互不拖累，失败只上报（清理失败下一轮再来）。
 */
export function startExitImportScheduler(
  db: Db,
  options: {
    clock: () => Date;
    onError: (error: unknown) => void;
    intervalMs: number;
    authorize?: Authorizer;
    monitor?: JobMonitor;
    registry?: ImportKindRegistry;
  },
) {
  const state = stateOf(db);
  const registry = options.registry ?? new ImportKindRegistry();
  state.clock = options.clock;
  // 进程重启后没有请求带入授权器：缺省按库建权限授权器；测试等场景可显式传入
  if (options.authorize) state.authorize = options.authorize;
  let running: Promise<void> | null = null;
  const timer = setInterval(
    () => {
      if (running) return;
      running = monitoredSlot(db, options.monitor, 'employment.exit-import', options.onError, async (fail) => {
        for await (const tenant of activeTenants(db, null)) {
          await drainExitImports(db, tenant.id).catch((error: unknown) => fail(error, tenant.id));
          // 与唤醒共用同租户单飞（§11）：唤醒的循环在跑就等它收尾后再扫一遍，不并行领下一批
          const drain = () => drainImports(db, tenant.id, registry).catch((error: unknown) => fail(error, tenant.id));
          await startLoop(db, tenant.id, 'import', drain);
          await purgeExpiredImports(db, tenant.id, registry).catch((error: unknown) => fail(error, tenant.id));
        }
      })
        .catch(options.onError)
        .finally(() => {
          running = null;
        });
    },
    Math.min(60_000, options.intervalMs),
  );
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
