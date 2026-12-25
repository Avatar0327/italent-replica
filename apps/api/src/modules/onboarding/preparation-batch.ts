/**
 * 准备事项批量办理（R2-T01 §9.1；16a-3b 第 2 轮）：先登记有序父请求，再逐项独立事务、派生台账提交，
 * 最后由父命令写最终回执。做法同离职交接批量（exit-handover-batch.ts，F-317）：
 * - 中途存储故障时，已落地的项不回滚；原键重提只处理尚未落地的项；
 * - 每项只在自己的事务里依次取锁（员工 → 业务头 → 阶段 → 任务），事务之间不持锁，相反顺序的批量不会互等；
 * - 返回前按当前受托关系逐项裁剪，直接重放与失败后回查都不披露已失效的旧回执。
 */
import { createHash } from 'node:crypto';
import { insertCommandFailure, RevisionConflictError, type Tx } from '@italent/db';
import {
  classifyCommandFailure,
  exemptProjectionDenial,
  CommandFailureError,
  commandFailureEntry,
  failureResponse,
  isDefiniteFailure,
  recordCommandFailure,
} from '../../audit/failures.js';
import {
  commandHash,
  projectBatchReceipt,
  replayAfterFailure,
  runCommand,
  type CommandGuard,
  type CommandResult,
} from '../../commands.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { EmploymentContext } from '../employment/types.js';
import type { completePreparation } from './preparation-work.js';
import { isPreparationReceiptVisible, requirePreparationReceiptVisible } from './preparation-work-access.js';

export interface PreparationBatchTarget {
  readonly id: string;
  readonly revision: number;
  readonly businessId: string;
  readonly businessRevision: number;
}
interface Receipt {
  readonly id: string;
  readonly status: string;
  readonly revision?: number;
  readonly code?: string;
}

const failed = (id: string, code: string): Receipt => ({ id, status: 'failed', code });
const derivedKey = (key: string, part: string) =>
  `be16-prep:${createHash('sha256')
    .update(JSON.stringify([key, part]))
    .digest('hex')}`;

/**
 * 非本人受托（404 / 403）的项不进回执，不泄露他人任务；确定的业务失败逐项回执原因；
 * 其余（存储故障、结果未知）不伪装成业务失败，整批原键重提，由已提交的子项台账恢复。
 */
function failureReceipt(id: string, error: unknown): Receipt | undefined {
  if (error instanceof RevisionConflictError) return failed(id, 'REVISION_CONFLICT');
  if (!isDefiniteFailure(error)) throw error;
  if (error.status === 403 || error.status === 404) return undefined;
  const details = error.details as { reason?: string } | undefined;
  return failed(id, details?.reason ?? error.code);
}

/**
 * 权限校验与逐项办理由路由处理函数直接传入（与单条办理同一调用深度）：F-039 基线按处理函数的近闭包取证，
 * 办理入口的对象 / 按钮 / 范围校验若藏在本文件更深处，探测会把它当成被削弱。
 */
export interface PreparationBatchHooks {
  readonly requireHandler: (tx: Tx, ctx: EmploymentContext) => Promise<void>;
  readonly complete: typeof completePreparation;
}

const batchGuard = (hooks: PreparationBatchHooks, ctx: EmploymentContext): CommandGuard => ({
  before: (tx) => hooks.requireHandler(tx, ctx),
});

/** 首次 / 完成回放 / 中断恢复都从 commands.ts 的统一出口验权；子事务不在父事务里另开连接。 */
export async function submitPreparationBatch(
  deps: TenantRouteDeps,
  ctx: EmploymentContext,
  key: string | undefined,
  fingerprint: unknown,
  input: { targets: readonly PreparationBatchTarget[]; values: Record<string, string> },
  hooks: PreparationBatchHooks,
): Promise<CommandResult> {
  if (key === undefined) throw new AppError('IDEMPOTENCY_KEY_REQUIRED', '写请求必须携带 Idempotency-Key');
  if (!/^[A-Za-z0-9:_-]{1,100}$/.test(key)) throw new AppError('VALIDATION_FAILED', 'Idempotency-Key 格式不合法');
  let completed: CommandResult | undefined;
  try {
    completed = await runPreparationBatch(deps, ctx, key, fingerprint, input, hooks);
    return { status: completed.status, body: await visibleBatchReceipt(deps, ctx, completed.body) };
  } catch (error) {
    if (completed && exemptProjectionDenial(error)) throw error;
    // 子命令可能已独立提交；裸回查 / 裁剪连接错误不能视为整批确定失败，并给出原批次恢复键。
    const failure = classifyCommandFailure(error, 'commit');
    await recordCommandFailure(deps.db, ctx, key, failure);
    const response = failureResponse(error, failure, key);
    if (response instanceof CommandFailureError) Object.assign(response.details as object, { commandId: key });
    throw response;
  }
}

async function runPreparationBatch(
  deps: TenantRouteDeps,
  ctx: EmploymentContext,
  key: string,
  fingerprint: unknown,
  input: { targets: readonly PreparationBatchTarget[]; values: Record<string, string> },
  hooks: PreparationBatchHooks,
): Promise<CommandResult> {
  const guard = batchGuard(hooks, ctx);
  // 先持久固定整批内容：进程在第一个子项后退出，换内容也必须在任何新业务写入前被拒绝。
  await runCommand(deps.db, ctx, {
    id: derivedKey(key, 'manifest'),
    fingerprint,
    guard,
    execute: async () => ({ status: 200, body: { batchCommandId: key } }),
  });
  const absent = new Error('批次尚未完成');
  let completed: CommandResult | undefined;
  try {
    completed = await replayAfterFailure(
      deps.db,
      ctx.tenantId,
      { ctx, commandId: key, requestHash: commandHash(ctx.userId, fingerprint) },
      absent,
      guard,
    );
  } catch (error) {
    if (error !== absent) throw error;
  }
  if (!completed) {
    const receipts: Receipt[] = [];
    for (const target of input.targets) {
      const context = { ...ctx, expectedRevision: target.revision };
      const childId = derivedKey(key, target.id);
      try {
        const result = await runCommand(deps.db, context, {
          id: childId,
          fingerprint: { batch: fingerprint, target },
          guard: {
            ...batchGuard(hooks, context),
            replayed: (tx) => requirePreparationReceiptVisible(tx, context, target.id),
          },
          execute: async (tx, commandId) => {
            try {
              // 保存点：确定的业务失败只回滚本项已做的写入，失败回执仍由本事务写进子台账，同键续跑不再重办
              return await tx.transaction(async (sp) => ({
                status: 200,
                body: await hooks.complete(sp, { ...context, commandId }, target.id, input.values, {
                  taskRevision: target.revision,
                  businessId: target.businessId,
                  businessRevision: target.businessRevision,
                }),
              }));
            } catch (error) {
              const receipt = failureReceipt(target.id, error);
              if (!receipt) throw error;
              // 失败审计与子回执同一事务提交：中断后要么都在、要么都不在，续跑重放不重复记
              const failure = classifyCommandFailure(error, 'execute');
              await insertCommandFailure(tx, commandFailureEntry(context, commandId, failure));
              return { status: 200, body: receipt };
            }
          },
        });
        receipts.push(result.body as Receipt);
      } catch (error) {
        const receipt = failureReceipt(target.id, error);
        if (receipt) receipts.push(receipt);
      }
    }
    completed = await runCommand(deps.db, ctx, {
      id: key,
      fingerprint,
      guard,
      execute: async () => ({ status: 202, body: { items: receipts } }),
    });
  }
  return completed;
}

/** 不返回旧受托关系下缓存的回执：当前不再是本人有效受托的项丢弃，不回显任务 ID 与失败原因。 */
async function visibleBatchReceipt(deps: TenantRouteDeps, ctx: EmploymentContext, body: unknown) {
  return projectBatchReceipt(deps.db, ctx, async (tx) => {
    const items: Receipt[] = [];
    for (const receipt of (body as { items: Receipt[] }).items)
      if (await isPreparationReceiptVisible(tx, ctx, receipt.id)) items.push(receipt);
    return { items };
  });
}
