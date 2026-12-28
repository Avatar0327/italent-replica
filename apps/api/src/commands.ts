/**
 * 写命令执行器：一个租户事务内完成“业务写 + 审计 + 命令台账”（AGENTS.md §10「幂等」「审计」）。
 * - 每个写命令都必须带客户端命令 ID（Idempotency-Key），缺失即 400 IDEMPOTENCY_KEY_REQUIRED，不存在绕过台账的写路径；
 * - 同键同内容 → 返回首次结果，不再执行；同键异内容 → 409 IDEMPOTENCY_CONFLICT；
 * - 执行失败时先回查台账（结果未知先回查，DEC-067）：并发的同键同内容请求中，败者可能因行锁后 revision 已变
 *   得到 409，或在主键上冲突，只要先提交者已记录同一命令，就重放其响应而不是报错。
 * 业务写入整体回滚；DEC-956 只为命令台账写入阶段可证实的本人 5xx 回滚作废原键。
 * 失败本身按“业务失败 / 存储不可写 / 结果未知”三类另记审计
 * （R1-T16，audit/failures.ts），结果未知时返回 503 RESULT_UNKNOWN，提示按原命令 ID 回查。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { commandLedger, type Db, eq, IdempotencyConflictError, sql, type Tx, withTenant } from '@italent/db';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  auditedFailure,
  classifyCommandFailure,
  type CommandFailure,
  type CommandPhase,
  failureResponse,
  recordCommandFailure,
  UNCLASSIFIED_ERROR_STATUS,
} from './audit/failures.js';
import { currentAuditRequest, mappedError } from './audit/request-context.js';
import { commandTypeOf } from './command-type.js';
import { AppError, deadlockConflict } from './errors.js';
import { auditActor } from './system-actor.js';
import { holdTenant, recheckTenant } from './modules/auth/session-resolver.js';
import type { TenantContext } from './tenant-context.js';
import { lockTenantInitGateShared } from './tenant-init-gate.js';
import { advisoryLock, advisoryLockSharedPair, asUuid } from './advisory-lock.js';
import { clearRejectionInFlight, markRejectionInFlight, newAttemptId } from './command-rejection.js';

export interface CommandResult {
  readonly status: ContentfulStatusCode;
  readonly body: unknown;
}

/**
 * 命令事务内的当前权限复核（可选，B1a 评定配置起用）。返回台账结果的路径只有一个出口 `ledgerExit`，直接重放与失败后回查
 * 都经过它；首次执行也从它进入同一个 `before`：
 * - `before`：事务内、查台账之前调用，按**当前**权限复核（对象 / 按钮 / 字段编辑权 / 数据范围）；首次执行时拒绝即整体回滚，
 *   业务写、审计、台账都不提交；
 * - `replayed`：命中台账后、返回之前调用，复核结果对象按当前范围仍可见。
 * 不传 guard 时 `ledgerExit` 就是查台账本身，行为与引入 guard 之前相同。
 */
export interface CommandGuard {
  before(tx: Tx): Promise<void>;
  /** DEC-1560：由 before 转抛的前置只读快照异常，不能证明本次写命令回滚。 */
  readonly snapshotError?: unknown;
  /** 使用租户台账的平台命令在执行后或披露前保护平台会话。 */
  hold?(tx: Tx): Promise<void>;
  replayed?(tx: Tx, result: CommandResult): Promise<void>;
  /**
   * 命中台账但要报 409 之前调用（同键异内容 IDEMPOTENCY_CONFLICT、原命令已作废 COMMAND_VOIDED），入参是台账里的原结果
   * 与是否作废行：需按原命令或本次目标复核现权的流程在此拒绝，越范围与未用键同形（DEC-1016）。缺省直接 409。
   */
  conflicted?(tx: Tx, original: CommandResult, voided: boolean): Promise<void>;
}

export interface Command {
  /** F-645：本命令可能初始化组织根或创建人员。 */
  readonly tenantInitGate?: boolean;
  /** 客户端命令 ID（Idempotency-Key 请求头）；必填。 */
  readonly id: string | undefined;
  readonly commandType?: string;
  /** 决定“同内容”的请求指纹（方法、路径、前置 revision、请求体等）。 */
  readonly fingerprint: unknown;
  readonly execute: (tx: Tx, commandId: string) => Promise<CommandResult>;
  /** 事务内的当前权限复核；缺省不复核（权限只在事务外检查）。 */
  readonly guard?: CommandGuard;
  /** 作废回执（DEC-956）里登记的来源标识（如任务 ID）：独立回查按它复核当前权限，不披露其内容。缺省不记录。 */
  readonly voidRef?: string;
  /** 作废回执（DEC-956）里登记的请求目标组织：创建没有对象引用，回查按它复核当前范围（F-599）。只存复核所需的组织 ID。 */
  readonly voidOrgIds?: readonly string[];
  /** 改组织的写入口明确登记“本次是否请求变更组织”，回查时只有明确登记为否才可省略 orgIds。 */
  readonly voidOrgsChanged?: boolean;
}

const COMMAND_ID = /^[A-Za-z0-9:_-]{1,100}$/;

/** 每次命令执行一份的失败即关登记位（DEC-1118）与拒绝边界（DEC-1123），只在 execute 回调内可见。 */
interface FailClosed {
  error?: AppError;
  /** 拒绝边界的截止时刻（performance.now 毫秒），未开启为空。 */
  deadline?: number;
  /** 同一截止时刻在请求时钟下的值：登记的拒绝对外公开的失败审计时间（DEC-1124）。 */
  alignedAt?: Date;
  /** 本命令的连接池：复核超出预算时从另一条连接取消本事务会话的当前语句。 */
  readonly db: Db;
  /** 同键在途标记的归属（DEC-1131）。 */
  readonly scope: TenantContext;
  readonly commandId: string;
  /** 本次尝试的在途标记编号（DEC-1133）；登记时才有。 */
  attemptId?: string;
}
const failClosedSlot = new AsyncLocalStorage<FailClosed>();

/**
 * 拒绝边界（DEC-1123）：起点到截止时刻的固定时长，其中最后 SETTLE_MS 留给取消与事务退出，其余是复核预算。
 * 依据：正常情况下起点之后的检查连同复核在数十毫秒内（F-617c 第 11 轮实测），预算与余量各留数倍；截止时刻即这类拒绝的固定时延。
 */
const BOUNDARY_MS = 800;
const SETTLE_MS = 300;
const CANCEL_RETRY_MS = 10;

/**
 * 开启拒绝边界（DEC-1123）：从此刻起计时。此后登记失败即关的拒绝（未获披露授权的拒绝）不论在哪一步、经过多少语句，
 * 都在事务回滚、锁释放之后，于应用层等到同一截止时刻，再提交失败审计并回应：不在事务里等，不延长持锁。同一次执行只认
 * 第一次开启。失败审计对外的时间记为该截止时刻（请求时钟下），不记真实写入时点（DEC-1124）；记录以提交为可见边界，
 * 两侧都不早于截止时刻可读，不靠比较读写节点的时钟（DEC-1126）。
 */
export function openRejectionBoundary() {
  const slot = failClosedSlot.getStore();
  if (!slot || slot.deadline !== undefined) return;
  slot.deadline = performance.now() + BOUNDARY_MS;
  slot.alignedAt = new Date((currentAuditRequest()?.clock() ?? new Date()).getTime() + BOUNDARY_MS);
}

/**
 * 在拒绝边界的可取消预算内复核（DEC-1123）：从边界起点统一计时，到截止时刻前 SETTLE_MS 为止，不按单条语句或单次等锁计，
 * 多条语句、慢查询、锁等待都在同一预算内。到点仍未返回即从连接池另一条连接取消本事务会话的当前语句，复核随即失败；
 * 空闲时到达的取消会被数据库忽略，所以每 CANCEL_RETRY_MS 重发直到复核结束，并等最后一次取消返回才交还事务，取消不会落到
 * 随后的回滚上。到点后复核即使返回也按失败处理；起点后的检查已耗尽预算则不复核。单连接的嵌入式库（PGlite）没有另一条连接、
 * 也没有别的会话持锁，只按复核结果处理。未开启边界时原样执行。
 */
export async function recheckWithinBoundary<T>(tx: Tx, recheck: () => Promise<T>): Promise<T> {
  const slot = failClosedSlot.getStore();
  if (slot?.deadline === undefined) return recheck();
  const result: unknown = await tx.execute(
    sql`SELECT pg_backend_pid() AS pid, strpos(version(), 'PGlite') > 0 AS embedded`,
  );
  const [session] = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as {
    pid: number;
    embedded: boolean;
  }[];
  if (session!.embedded) return recheck();
  const budget = slot.deadline - SETTLE_MS - performance.now();
  if (budget <= 0) throw new Error('起点后的检查已耗尽拒绝边界的复核预算');
  let settled = false;
  let cancelling: Promise<unknown> | undefined;
  const cancel = async () => {
    while (!settled) {
      await slot.db.execute(sql`SELECT pg_cancel_backend(${session!.pid})`);
      if (!settled) await sleep(CANCEL_RETRY_MS);
    }
  };
  const timer = setTimeout(() => (cancelling = cancel().catch(() => undefined)), budget);
  try {
    const value = await recheck();
    if (cancelling) throw new Error('复核超出拒绝边界的时间预算');
    return value;
  } finally {
    settled = true;
    clearTimeout(timer);
    await cancelling;
  }
}

/**
 * 登记的拒绝在业务事务退出后，于应用层按单调时钟等到拒绝边界的截止时刻，返回对外的失败审计时间（对齐后的时刻，DEC-1124），
 * 随后才提交失败审计并回应（DEC-1123、DEC-1126）：审计提交即对审计读者可见，两侧都在截止之后。已过截止不等。
 * 未登记或未开启边界的失败不等，返回空，照常取写入时的请求时钟。
 */
async function untilBoundary(slot: FailClosed): Promise<Date | undefined> {
  if (!slot.error || slot.deadline === undefined) return undefined;
  const wait = slot.deadline - performance.now();
  if (wait > 0) await sleep(wait);
  return slot.alignedAt;
}

/**
 * 失败即关（DEC-1118）：执行中命中须复核才能披露的对象时，先登记“复核未确认时对外的错误”，复核确认可读后调用返回的
 * 函数撤销；已判定的未获披露授权的拒绝也登记，与之共用同一拒绝边界（DEC-1123）。事务退出后登记仍在，不论外层是该错误本身、
 * 连接关闭、驱动拒绝外层事务还是存储不可写，一律按登记的错误归类、记失败审计并回应，与该错误原样抛出同形；
 * 登记不在时各路径保持原分类。调用方仍须自行抛出该错误。
 */
export async function holdFailClosed(error: AppError): Promise<() => void> {
  const slot = failClosedSlot.getStore();
  if (slot) slot.error = error;
  const confirmed = () => {
    if (slot) slot.error = undefined;
  };
  if (slot?.deadline !== undefined && !slot.attemptId) {
    slot.attemptId = newAttemptId();
    // 登记当时就留下本次尝试的同键在途标记，早于复核、业务事务退出与任何连接故障；此后事务退出路径上不再等任何语句（DEC-1131、DEC-1133）
    const waitMs = slot.deadline - SETTLE_MS - performance.now();
    await markRejectionInFlight(slot.db, slot.scope, slot.commandId, slot.attemptId, waitMs);
  }
  return confirmed;
}

/** F-537：按租户和发起人隔离，避免结果查询受他人同键写入影响。 */
export const commandExecutionKey = (tenantId: string, userId: string, commandId: string) =>
  ['command-execution:', asUuid(tenantId), ':', userId.toLowerCase(), ':', commandId] as const;

const ledgerWriteKey = (tenantId: string, commandId: string) =>
  ['command-ledger-write:', asUuid(tenantId), ':', commandId] as const;

function lockCommandLedger(tx: Tx, ctx: TenantContext, commandId: string) {
  // 台账键保护同租户同键的写入与作废；发起人键保留 F-120 失败回查的隔离。
  return advisoryLockSharedPair(
    tx,
    ledgerWriteKey(ctx.tenantId, commandId),
    commandExecutionKey(ctx.tenantId, ctx.userId, commandId),
  );
}

/** DEC-956：专用台账回执只存旧键拒绝码和初次 5xx 的 HTTP 状态。 */
export function voidedCommandHttpStatus(entry: Pick<CommandResultRow, 'responseStatus' | 'responseBody'>) {
  if (entry.responseStatus !== 409) return undefined;
  const body = entry.responseBody as { code?: unknown; rollbackHttpStatus?: unknown } | null;
  return body?.code === 'COMMAND_VOIDED' && typeof body.rollbackHttpStatus === 'number'
    ? body.rollbackHttpStatus
    : undefined;
}
type CommandResultRow = typeof commandLedger.$inferSelect;

const voidedBody = (
  rollbackHttpStatus: number,
  { voidRef: ref, voidOrgIds: orgIds, voidOrgsChanged: orgsChanged }: Command,
) => ({
  code: 'COMMAND_VOIDED',
  rollbackHttpStatus,
  ...(ref ? { ref } : {}),
  ...(orgIds?.length ? { orgIds } : {}),
  ...(orgsChanged === undefined ? {} : { orgsChanged }),
});

function beginCommandRequest(ctx: TenantContext, command: Command) {
  const commandId = command.id;
  if (commandId === undefined) throw new AppError('IDEMPOTENCY_KEY_REQUIRED', '写请求必须携带 Idempotency-Key');
  if (!COMMAND_ID.test(commandId)) throw new AppError('VALIDATION_FAILED', 'Idempotency-Key 格式不合法');
  const requestHash = commandHash(ctx.userId, command.fingerprint);
  const request = currentAuditRequest();
  const scope = request?.state.commands;
  if (scope) scope.commandCount = (scope.commandCount ?? 0) + 1;
  if (request?.commandId && request.commandId !== commandId) request.state.usedDerivedCommand = true;
  return { commandId, requestHash, request };
}

export async function runCommand(db: Db, ctx: TenantContext, command: Command): Promise<CommandResult> {
  const { commandId, requestHash, request } = beginCommandRequest(ctx, command);
  const key = { commandId, requestHash, ctx };
  const actorUserId = auditActor(ctx.userId);
  const commandType = commandTypeOf(request?.method, request?.path) ?? command.commandType ?? null;
  let [phase, startedLedgerWrite]: [CommandPhase, boolean] = ['execute', false];
  const { session: _session, ...scope } = ctx;
  const failClosed: FailClosed = { db, scope, commandId };
  try {
    return await withTenant(db, ctx.tenantId, async (tx) => {
      if (command.tenantInitGate) await lockTenantInitGateShared(tx, ctx.tenantId);
      await lockCommandLedger(tx, ctx, commandId);
      const replay = await ledgerExit(tx, key, command.guard);
      if (replay) return replay;
      const result = await executeFailClosed(tx, command, failClosed);
      // DEC-1474：复核锁超时仍允许同键重提，取齐锁之后才进入回执阶段。
      if (command.guard?.hold) await command.guard.hold(tx);
      if (ctx.session) await holdTenant(tx, ctx);
      startedLedgerWrite = true;
      await tx.insert(commandLedger).values({
        tenantId: ctx.tenantId,
        commandId,
        requestHash,
        responseStatus: result.status,
        responseBody: result.body,
        actorUserId,
        commandType,
      });
      // 回调返回后由驱动提交：此后的错误可能发生在提交请求已发出之后
      phase = 'commit';
      return result;
    });
  } catch (raw) {
    // 登记仍在时外层错误不参与归类（DEC-1118）；未写成功台账时也不回查：同键台账只能来自别的请求，会覆盖登记（DEC-1119）
    const error = failClosed.error ?? raw;
    let final: unknown = error;
    let recheckFailed = false;
    try {
      if (failClosed.error && !startedLedgerWrite) throw error;
      // 回查同样经过 ledgerExit：撤权后，并发败者也拿不到先提交者的结果（#199 第 3 轮）
      return await replayAfterFailure(db, ctx.tenantId, key, error, command.guard);
    } catch (thrown) {
      recheckFailed =
        thrown !== error && !(thrown instanceof AppError) && !(thrown instanceof IdempotencyConflictError);
      if (!recheckFailed) final = thrown;
    }
    const failure = classifyCommandFailure(final, phase, recheckFailed);
    // 业务执行和取锁阶段失败保留同键重试。只在写入回执的阶段记录可解锁的回滚证据。
    const confirmedRollback =
      startedLedgerWrite &&
      phase === 'execute' &&
      !recheckFailed &&
      final === error &&
      failure.outcome !== 'unknown' &&
      (failure.httpStatus ?? UNCLASSIFIED_ERROR_STATUS) >= 500;
    const rollbackHttpStatus =
      failure.outcome === 'storage_unwritable' ? 503 : (failure.httpStatus ?? UNCLASSIFIED_ERROR_STATUS);
    // DEC-1560：将作废原键时不提示同键重试。总回执回滚不能证明派生子事务也回滚。
    const willVoid =
      confirmedRollback && request?.commandId === commandId && !request.state.usedDerivedCommand && actorUserId;
    const retryable =
      final === raw && !recheckFailed && !failClosed.error && !willVoid && final !== command.guard?.snapshotError;
    // 登记的拒绝先等到截止时刻，再提交失败审计：提交即可见边界（DEC-1126）
    const voided = await recordCommandFailure(
      db,
      { ...scope, occurredAt: await untilBoundary(failClosed) },
      commandId,
      auditedFailure(failure, mappedStatus(final, failure, retryable)),
      willVoid
        ? (tx, createdAt) =>
            voidCommand(tx, {
              tenantId: ctx.tenantId,
              commandId,
              requestHash,
              actorUserId,
              commandType,
              createdAt,
              responseStatus: 409,
              responseBody: voidedBody(rollbackHttpStatus, command),
            })
        : undefined,
      settleInFlight(failClosed, ctx, commandId),
    );
    throw failureResponse(final, failure, commandId, voided);
  }
}

/** DEC-1555：模块映射优先。回查未命中且未替换原异常时才登记，作废判断仍用原分类。 */
function mappedStatus(error: unknown, failure: CommandFailure, retryable: boolean): number | undefined {
  const mapped = mappedError(error);
  if (mapped instanceof AppError) return mapped.status;
  const request = currentAuditRequest();
  if (request && retryable && failure.outcome === 'business_failed' && failure.errorCode === '40P01') {
    request.state.tenantDeadlock = error;
    return deadlockConflict(error)?.status;
  }
  return undefined;
}

/** 失败审计提交的同一事务里清除本次尝试的在途标记（只有登记过拒绝的尝试留过标记）。 */
const settleInFlight = ({ attemptId }: FailClosed, ctx: TenantContext, commandId: string) =>
  attemptId === undefined ? undefined : (tx: Tx) => clearRejectionInFlight(tx, ctx, commandId, attemptId);

/**
 * 执行命令。登记的拒绝已在登记时留下同键在途标记（holdFailClosed，DEC-1131）：事务退出放命令锁起到失败审计提交止，回查据此
 * 与锁被持有时同形。复核确认可读后撤销了登记、命令又正常返回的，标记随业务事务一并清除；其余失败由失败审计的事务清除。
 */
async function executeFailClosed(tx: Tx, command: Command, slot: FailClosed) {
  const result = await failClosedSlot.run(slot, () => command.execute(tx, slot.commandId));
  if (slot.attemptId && !slot.error) await clearRejectionInFlight(tx, slot.scope, slot.commandId, slot.attemptId);
  return result;
}

async function voidCommand(tx: Tx, entry: typeof commandLedger.$inferInsert): Promise<boolean> {
  await advisoryLock(tx, ...ledgerWriteKey(entry.tenantId, entry.commandId));
  // 持锁前可能已有并发写入完成。台账已有结论时，原结论优先且不记录可解锁证据。
  const inserted = await tx
    .insert(commandLedger)
    .values(entry)
    .onConflictDoNothing()
    .returning({ commandId: commandLedger.commandId });
  return inserted.length > 0;
}

interface LedgerKey {
  readonly ctx?: TenantContext;
  readonly commandId: string;
  readonly requestHash: string;
}

/**
 * 命令失败后回查台账：已有同键同内容的记录 → 重放；同键异内容 → 409 IDEMPOTENCY_CONFLICT；
 * 台账里没有 → 原样抛出原错误。与直接重放走同一个出口（含 guard）。单独导出以便对“并发败者”路径做确定性测试。
 */
export async function replayAfterFailure(
  db: Db,
  tenantId: string,
  key: LedgerKey,
  error: unknown,
  guard?: CommandGuard,
): Promise<CommandResult> {
  const replay = await withTenant(db, tenantId, (tx) => ledgerExit(tx, key, guard, true));
  if (!replay) throw error;
  return replay;
}

/**
 * 返回台账结果的唯一出口：先按当前权限复核，再查台账，命中则复核结果可见性后才交出。新增任何回查分支都必须走这里，
 * 不得直接调用 findReplay 返回结果（DEC-385③：同类问题曾两次换出口重现）。
 */
async function ledgerExit(tx: Tx, key: LedgerKey, guard?: CommandGuard, afterFailure = false) {
  if (key.ctx?.session) await recheckTenant(tx, key.ctx);
  await guard?.before(tx);
  const replay = await findReplay(tx, key, guard);
  try {
    if (replay) await guard?.replayed?.(tx, replay);
  } catch (error) {
    if (error instanceof AppError && guard?.hold) await guard.hold(tx);
    throw error;
  }
  if ((replay || afterFailure) && guard?.hold) await guard.hold(tx);
  if (replay && key.ctx?.session) await holdTenant(tx, key.ctx);
  return replay;
}

export function commandHash(userId: string, fingerprint: unknown): string {
  return createHash('sha256').update(JSON.stringify({ userId, fingerprint })).digest('hex');
}

/** 总回执已提交，独立投影也要在披露前持锁复核同一会话（正式登录 §5.5.1）。 */
export function projectBatchReceipt<T>(db: Db, ctx: TenantContext, project: (tx: Tx) => Promise<T>): Promise<T> {
  return withTenant(db, ctx.tenantId, async (tx) => {
    if (ctx.session) await recheckTenant(tx, ctx);
    const receipt = await project(tx);
    if (ctx.session) await holdTenant(tx, ctx);
    return receipt;
  });
}

async function findReplay(
  tx: Tx,
  { commandId, requestHash, ctx }: LedgerKey,
  guard?: CommandGuard,
): Promise<CommandResult | undefined> {
  const [entry] = await tx.select().from(commandLedger).where(eq(commandLedger.commandId, commandId));
  if (!entry) return undefined;
  const original = { status: entry.responseStatus as ContentfulStatusCode, body: entry.responseBody };
  const conflict = entry.requestHash !== requestHash;
  const voided = voidedCommandHttpStatus(entry) !== undefined;
  if (conflict || voided) {
    await guard?.conflicted?.(tx, original, voided);
    if (guard?.hold) await guard.hold(tx);
    if (ctx?.session) await holdTenant(tx, ctx);
  }
  if (conflict) throw new AppError('IDEMPOTENCY_CONFLICT', '同一命令 ID 已用于不同内容的请求');
  if (voided) throw new AppError('COMMAND_VOIDED', '原命令已作废，请核对后重新提交');
  return original;
}
