import { z } from 'zod';
import {
  hideDeniedVoided,
  voidedLowerRef,
  voidedSchema,
  type CommandResultDeps,
  type CommandResultRegistration,
} from '../command-result/registry.js';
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
export const INTEGRATION_COMMAND_RESULTS: CommandResultRegistration[] = (
  Object.keys(integrationActions) as IntegrationCommandAction[]
).map((action) => {
  const commandType = integrationCommandType(action);
  return {
    commandType,
    async authorize(tx, deps, ctx, body) {
      const context = batchContext({ deps, ctx });
      if (action === 'startBatch') {
        const parsed = batchReceipt.safeParse(body);
        if (!parsed.success || !(await filterIntegrationBatch(tx, deps, context, parsed.data.items)).length)
          throw integrationMissing();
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
      const items =
        action === 'startBatch' && scope
          ? await filterIntegrationBatch(scope.tx, scope.deps, batchContext(scope), batchReceipt.parse(body).items)
          : undefined;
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
