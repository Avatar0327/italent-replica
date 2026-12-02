import { z } from 'zod';
import {
  hideDeniedVoided,
  voidedLowerRef,
  voidedSchema,
  type CommandResultRegistration,
} from '../command-result/registry.js';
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
export const INTEGRATION_COMMAND_RESULTS: CommandResultRegistration[] = (
  Object.keys(integrationActions) as IntegrationCommandAction[]
).map((action) => {
  const commandType = integrationCommandType(action);
  return {
    commandType,
    async authorize(tx, deps, ctx, body) {
      const context = { ...ctx, now: deps.clock(), expectedRevision: 0, commandId: '' };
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
    project(body, { commandId, completedAt }) {
      const row = action === 'startBatch' ? undefined : receipt.parse(body);
      return {
        commandId,
        commandType,
        status: 'succeeded',
        businessType: null,
        businessId: row?.id ?? null,
        revision: row?.revision ?? null,
        completedAt,
        httpStatus: action === 'start' ? 201 : 200,
      };
    },
  };
});
