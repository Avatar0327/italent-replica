import type { Tx } from '@italent/db';
import { z } from 'zod';
import {
  hideDeniedVoided,
  voidedLowerRef,
  voidedSchema,
  type CommandResultDeps,
  type CommandResultRegistration,
} from '../command-result/registry.js';
import { AppError } from '../../errors.js';
import type { TenantContext } from '../../tenant-context.js';
import {
  integrationActions,
  requireIntegrationAction,
  type IntegrationCommandAction,
} from './integration-commands-access.js';
import { filterIntegrationBatch } from './integration-commands-batch.js';
import { integrationCommandType } from './integration-commands-routes.js';
import { visibleIntegrationTarget } from './integration-commands.js';
import { integrationMissing } from './integration-task-lock.js';

const receipt = z.strictObject({
  id: voidedLowerRef,
  ref: voidedLowerRef,
  revision: z.int().positive(),
  status: z.string(),
  code: z.literal('INTEGRATION_MENTOR_UNAVAILABLE').optional(),
});
const batchReceipt = z.strictObject({
  items: z.array(
    z.strictObject({
      id: voidedLowerRef,
      status: z.string(),
      revision: z.int().optional(),
      code: z.string().optional(),
    }),
  ),
});
const batchContext = ({ deps, ctx }: { deps: CommandResultDeps; ctx: TenantContext }) => ({
  ...ctx,
  now: deps.clock(),
  expectedRevision: 0,
  commandId: '',
});
/**
 * 批量回查当前仍可见的逐条结果。动作权限被撤（403）、结果形状异常和一条都不可见都按不存在 404，
 * 不披露命令存在（F-734）；授权与投影各调一次，以每次的最终结果为准，不信前一次。
 */
async function visibleBatch(scope: { tx: Tx; deps: CommandResultDeps; ctx: TenantContext }, body: unknown) {
  const parsed = batchReceipt.safeParse(body);
  if (!parsed.success) throw integrationMissing();
  const items = await filterIntegrationBatch(scope.tx, scope.deps, batchContext(scope), parsed.data.items).catch(
    (error: unknown) => {
      throw error instanceof AppError && error.status === 403 ? integrationMissing() : error;
    },
  );
  if (!items.length) throw integrationMissing();
  return items;
}
export const INTEGRATION_COMMAND_RESULTS: CommandResultRegistration[] = (
  Object.keys(integrationActions) as IntegrationCommandAction[]
).map((action) => {
  const commandType = integrationCommandType(action);
  return {
    commandType,
    async authorize(tx, deps, ctx, body) {
      const context = batchContext({ deps, ctx });
      if (action === 'startBatch') {
        await visibleBatch({ tx, deps, ctx }, body);
        return;
      }
      const parsed = receipt.safeParse(body);
      if (!parsed.success) throw integrationMissing();
      await requireIntegrationAction(tx, deps, ctx, action);
      await visibleIntegrationTarget(tx, deps, context, action, parsed.data.ref);
    },
    authorizeVoided(tx, deps, ctx, ref) {
      return hideDeniedVoided(async () => {
        if (!ref || action === 'startBatch') throw integrationMissing();
        await requireIntegrationAction(tx, deps, ctx, action);
        await visibleIntegrationTarget(
          tx,
          deps,
          { ...ctx, now: deps.clock(), expectedRevision: 0, commandId: '' },
          action,
          ref,
        );
      });
    },
    voidedPayload: voidedSchema({ ref: voidedLowerRef }),
    async project(body, { commandId, completedAt }, scope) {
      const row = action === 'startBatch' ? undefined : receipt.parse(body);
      // F-734：批量发起只此一类额外带逐条结果，与直接响应同一过滤函数，按当前权限重新裁剪
      const items = action === 'startBatch' && scope ? await visibleBatch(scope, body) : undefined;
      return {
        commandId,
        commandType,
        status: 'succeeded',
        businessType: null,
        businessId: row?.id ?? null,
        revision: row?.revision ?? null,
        completedAt,
        httpStatus: action === 'start' ? 201 : 200,
        ...(items && { items }),
      };
    },
  };
});
