import { isUuid, withTenant, type Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps, TenantRouteModule } from '../../routes.js';
import { tenantOf, type TenantContext } from '../../tenant-context.js';
import { requireEmploymentWrite, updateContextInTransaction } from '../employment/context.js';
import {
  assertRetryReceiptVisible,
  LATE_AFTER_TERMINATION_REASON,
  retryNotPending,
  type RetryReceipt,
} from '../employment/late-termination-disclosure.js';
import { offerEditResultVisible } from '../offer/command-result.js';
import { requireBusinessWriteScope } from '../employment/replay-guard.js';
import { readOwnCommandResult } from './service.js';

/** 与 commands.ts 的 Idempotency-Key 同一格式；不合法的命令 ID 不可能存在，直接 400。 */
const COMMAND_ID = /^[A-Za-z0-9:_-]{1,100}$/;
const ACTIVATION_RETRY_COMMAND = 'POST /api/tenant/employment/businesses/:id/activation/retry';

/** F-120 本人命令摘要复核重试单的当前权限、范围和原失败尝试。 */
async function authorizeActivationRetryResult(tx: Tx, deps: TenantRouteDeps, tenant: TenantContext, body: unknown) {
  const receipt = body as RetryReceipt | null;
  if (receipt?.activation?.failureReason !== LATE_AFTER_TERMINATION_REASON) return;
  const ctx = await updateContextInTransaction(tx, deps, tenant);
  await requireEmploymentWrite(ctx, 'update', {}, 'Employment.RetryActivation');
  if (typeof receipt.id !== 'string' || !isUuid(receipt.id)) throw retryNotPending();
  await requireBusinessWriteScope(tx, ctx.authorize!, ctx, receipt.id);
  await assertRetryReceiptVisible(tx, ctx, body);
}

export const registerCommandResultRoutes: TenantRouteModule = (router, deps) => {
  router.get('/api/tenant/commands/:commandId/result', async (c) => {
    const ctx = tenantOf(c);
    const commandId = c.req.param('commandId');
    if (!COMMAND_ID.test(commandId)) throw new AppError('VALIDATION_FAILED', '命令 ID 格式不合法');
    const result = await withTenant(deps.db, ctx.tenantId, (tx) =>
      readOwnCommandResult(
        tx,
        ctx,
        commandId,
        deps,
        async (commandType, body) => {
          if (commandType === ACTIVATION_RETRY_COMMAND) await authorizeActivationRetryResult(tx, deps, ctx, body);
        },
        (body) => offerEditResultVisible(tx, deps, ctx, body),
      ),
    );
    c.header('Cache-Control', 'private, no-store');
    // 不是本人的、不存在的、结果未知的同为 404；前端不得把 404 当作确定失败
    if (!result) throw new AppError('NOT_FOUND', '没有找到本人发起的该命令结果');
    return c.json(result);
  });
};
