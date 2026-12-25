/**
 * 失败命令三类审计（AGENTS.md §10「审计」；PR #1 Codex 审计第三轮第 1 条转入 R1-T16，docs/08_设计/R1-T00 §8）。
 * 判定规则与平台命令共用（@italent/db command-failure.ts）：
 * - 业务失败：返回原错误；
 * - 存储不可写：返回 503 STORAGE_UNWRITABLE；结果未知：返回 503 RESULT_UNKNOWN，客户端按原命令 ID 回查（DEC-067）。
 *   这两类以 CommandFailureError 抛出并携带分类，调用方（调度器、逐条回执）据此区分“确定失败”与“结果未知 /
 *   存储故障”，不能只看它是不是应用错误（PR #75 第二轮 P2-8）。
 * 业务写入已整体回滚，失败审计在独立事务里另写一条；审计库也写不进去时落到兜底通道（结构化进程日志），
 * 受控接收器沿用同一个事件编号；默认进程日志只记分类和错误码。同一请求只记一次：执行器记过的，入口兜底不再记。
 */
import {
  classifyCommandFailure,
  type CommandFailure,
  type CommandFailureInput,
  connectionCode,
  type Db,
  insertCommandFailure,
  pgErrorCode,
  storageLogCode,
  type Tx,
  withTenant,
} from '@italent/db';
import { randomUUID } from 'node:crypto';
import { AppError, errorLogCode } from '../errors.js';
import { auditActor } from '../system-actor.js';
import { currentAuditRequest, exemptFromFailureAudit } from './request-context.js';

export { classifyCommandFailure, type CommandFailure, type CommandPhase } from '@italent/db';

/** 存储不可写或结果未知：仍是 503 应用错误（HTTP 映射不变），但带着分类，调用方不得当作确定的业务失败。 */
export class CommandFailureError extends AppError {
  constructor(
    readonly failure: CommandFailure,
    commandId: string,
    voided = false,
  ) {
    const unknown = failure.outcome === 'unknown';
    super(
      'SERVICE_UNAVAILABLE',
      storageFailureMessage(unknown, voided),
      unknown ? { reason: 'RESULT_UNKNOWN', commandId } : { reason: 'STORAGE_UNWRITABLE' },
    );
    this.name = 'CommandFailureError';
  }
}

function storageFailureMessage(unknown: boolean, voided: boolean) {
  if (unknown) return '提交结果未知，请按原命令 ID 回查后再决定是否重提';
  if (voided) return '存储暂时不可写，请按原命令 ID 回查后重新提交';
  return '存储暂时不可写，请稍后按原命令 ID 重提';
}

/** 确定的业务失败（可据此记“失败”）；存储不可写、结果未知与非应用错误都不是。 */
export function isDefiniteFailure(error: unknown): error is AppError {
  return error instanceof AppError && !(error instanceof CommandFailureError);
}

/** 只用于已经取得成功台账的独立投影。明确的披露拒绝不应触发批量入口或 HTTP 兜底的失败审计。 */
export function exemptProjectionDenial(error: unknown): boolean {
  const failure = classifyCommandFailure(error, 'commit');
  const status = failure.httpStatus;
  if (failure.outcome !== 'business_failed' || typeof status !== 'number' || status < 400 || status >= 500)
    return false;
  exemptFromFailureAudit();
  return true;
}

/** 返回给客户端的错误：业务失败保持原错误；另两类统一 503，带机器可读的原因（AGENTS.md §10「错误」）。 */
export function failureResponse(error: unknown, failure: CommandFailure, commandId: string, voided = false): unknown {
  return failure.outcome === 'business_failed' ? error : new CommandFailureError(failure, commandId, voided);
}

/** 未分类异常经 HTTP 错误边界得到的状态（errors.ts handleError 对非应用错误一律 500）。 */
export const UNCLASSIFIED_ERROR_STATUS = 500;

/**
 * 记入失败审计的分类：确定回滚的未分类异常（裸异常、非存储类数据库错误）没有自带状态，审计须记下 HTTP 边界
 * 实际返回的状态——F-120 据 http_status>=500 把命令判为“结果未知”，缺了就会被读成确定失败，记错成 500 又会把
 * 模块错误边界已映射成 409 的并发冲突（合同 / 360 的 40001 等）误判成结果未知。
 * - 执行器（runCommand）传外层映射（mapErrors / mapErrorsUnder 登记）算出的状态，没有登记映射则不传，按错误边界默认补 500；
 * - 入口兜底在 `await next()` 之后，传入实际发出的响应状态：>=400 按实际记，其余（不应出现）退回 500。
 * 租户命令的所有失败审计出口（执行器、入口兜底、批量发起交接）都经此函数，口径唯一（F-598）。
 * 存储不可写 / 结果未知的状态另有口径（回查时才知道），沿用 classifyCommandFailure 的空值，不在此猜。
 */
export function auditedFailure(failure: CommandFailure, responseStatus?: number): CommandFailure {
  if (failure.outcome !== 'business_failed' || failure.httpStatus != null) return failure;
  const actual = responseStatus !== undefined && responseStatus >= 400 ? responseStatus : UNCLASSIFIED_ERROR_STATUS;
  return { ...failure, httpStatus: actual };
}

export type AuditFallbackRecord = CommandFailureInput & {
  readonly id: string;
  readonly occurredAt: Date;
  readonly storageError: string;
};

let fallbackSink: (record: AuditFallbackRecord) => void = (record) => {
  const { outcome } = record;
  const storageError =
    record.storageError === 'CONNECTION_LOST'
      ? record.storageError
      : (storageLogCode({ code: record.storageError }) ?? 'UNKNOWN');
  const errorCode = errorLogCode({ code: record.errorCode });
  console.error(JSON.stringify({ type: 'audit.command_failure.fallback', outcome, errorCode, storageError }));
};

/** 替换兜底通道（测试或接入外部日志系统）；返回恢复原通道的函数。 */
export function setAuditFallbackSink(sink: (record: AuditFallbackRecord) => void): () => void {
  const previous = fallbackSink;
  fallbackSink = sink;
  return () => {
    fallbackSink = previous;
  };
}

/**
 * 失败审计行的上下文。`occurredAt` 是对外公开的事件时间，给了就优先于请求时钟：拒绝边界内登记的拒绝传对齐后的时刻，
 * 不落真实写入时点（DEC-1124）；`now` 是没有请求上下文时的兜底。
 */
interface FailureContext {
  readonly tenantId: string;
  readonly userId: string;
  readonly now?: Date;
  readonly occurredAt?: Date;
}

/** 失败命令审计行；与业务写入同一事务写入的调用方（批量子项的确定失败回执）也用它，保证口径一致。 */
export function commandFailureEntry(ctx: FailureContext, commandId: string, failure: CommandFailure) {
  const request = currentAuditRequest();
  return {
    id: randomUUID(),
    tenantId: ctx.tenantId,
    actorUserId: auditActor(ctx.userId),
    commandId,
    ...failure,
    confirmedRollback: undefined,
    method: request?.method ?? null,
    path: request?.path ?? null,
    occurredAt: ctx.occurredAt ?? request?.clock() ?? ctx.now ?? new Date(),
    ...(request ? { source: request.source } : {}),
  };
}

export async function recordCommandFailure(
  db: Db,
  ctx: FailureContext,
  commandId: string,
  failure: CommandFailure,
  voidOldCommand?: (tx: Tx, occurredAt: Date) => Promise<boolean>,
  /** 与失败审计同事务的收尾（清除同键在途标记，DEC-1131）。 */
  settle?: (tx: Tx) => Promise<void>,
): Promise<boolean> {
  const request = currentAuditRequest();
  if (request) request.state.failureRecorded = true;
  const entry = commandFailureEntry(ctx, commandId, failure);
  try {
    return await withTenant(db, ctx.tenantId, async (tx) => {
      // DEC-956：事务一起提交作废台账与回滚证据。写任一项失败时，查询无法读到半份结论。
      const voided = await voidOldCommand?.(tx, entry.occurredAt);
      await insertCommandFailure(tx, { ...entry, confirmedRollback: voided ? true : undefined });
      await settle?.(tx);
      return voided ?? false;
    });
  } catch (storageError) {
    fallbackSink({ ...entry, storageError: pgErrorCode(storageError) ?? connectionCode(storageError) ?? 'UNKNOWN' });
    return false;
  }
}
