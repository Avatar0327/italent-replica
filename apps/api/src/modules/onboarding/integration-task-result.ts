import type { Tx } from '@italent/db';
import { z } from 'zod';
import type { TenantContext } from '../../tenant-context.js';
import {
  hideDeniedVoided,
  voidedLowerRef,
  voidedSchema,
  type CommandResultRegistration,
} from '../command-result/registry.js';
import { INTEGRATION_FORM_COMMAND, requireIntegrationFormReceipt } from './integration-task-complete.js';
import { integrationMissing } from './integration-task-lock.js';
import type { MyIntegrationAccess } from './integration-task-access.js';

const receipt = z.strictObject({
  id: voidedLowerRef,
  revision: z.number().int().positive(),
  status: z.enum(['completed', 'processing']),
});

async function requireVisible(
  tx: Tx,
  deps: MyIntegrationAccess,
  ctx: TenantContext,
  id: string | undefined,
  commandId?: string,
) {
  if (!id) throw integrationMissing();
  await hideDeniedVoided(() => requireIntegrationFormReceipt(tx, deps, ctx, id, commandId));
}

export const INTEGRATION_FORM_RESULT: CommandResultRegistration = {
  commandType: INTEGRATION_FORM_COMMAND,
  authorize(tx, deps, ctx, body, commandId) {
    const result = receipt.safeParse(body);
    return requireVisible(tx, deps, ctx, result.data?.id, commandId);
  },
  // 作废行没有命令 ID：只验任务可见，不带第 5 个参数（那是组织范围，不是命令 ID）
  authorizeVoided: (tx, deps, ctx, ref) => requireVisible(tx, deps, ctx, ref),
  voidedPayload: voidedSchema({ ref: voidedLowerRef }),
  project(body, { commandId, completedAt }) {
    const { id, revision } = receipt.parse(body);
    return {
      commandId,
      completedAt,
      commandType: INTEGRATION_FORM_COMMAND,
      businessId: id,
      businessType: null,
      revision,
      status: 'succeeded',
      httpStatus: 200,
    };
  },
};
