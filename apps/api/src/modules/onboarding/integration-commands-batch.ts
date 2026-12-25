import { createHash } from 'node:crypto';
import { insertCommandFailure, RevisionConflictError, type Tx } from '@italent/db';
import {
  classifyCommandFailure,
  exemptProjectionDenial,
  commandFailureEntry,
  failureResponse,
  recordCommandFailure,
} from '../../audit/failures.js';
import { commandHash, projectBatchReceipt, replayAfterFailure, runCommand } from '../../commands.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { BusinessContext } from '../job/context.js';
import { integrationDenied, requireIntegrationAction } from './integration-commands-access.js';
import type { IntegrationProcessRegistrations } from './integration-process-adapter.js';
import { readProcessRegistrations } from './integration-process-registry.js';
import {
  createIntegrationPlan,
  integrationCommandTarget,
  notifyIntegrationStartFailure,
  type IntegrationTarget,
} from './integration-commands.js';

type Item = { id: string; status: string; revision?: number; code?: string };
const keyOf = (key: string, part: string) =>
  'be16-integration:' +
  createHash('sha256')
    .update(JSON.stringify([key, part]))
    .digest('hex');

export async function filterIntegrationBatch(
  tx: Tx,
  deps: Pick<TenantRouteDeps, 'authorize' | 'clock'>,
  ctx: BusinessContext,
  items: readonly Item[],
) {
  await requireIntegrationAction(tx, deps, ctx, 'startBatch');
  const visible: Item[] = [];
  for (const item of items) {
    try {
      const { cycle } = await integrationCommandTarget(tx, deps, ctx, 'startBatch', item.id);
      if (cycle.active || item.status === 'failed') visible.push(item);
    } catch (error) {
      if (!integrationDenied(error)) throw error;
    }
  }
  return visible;
}

export async function startIntegrationBatch(
  deps: TenantRouteDeps,
  ctx: BusinessContext,
  key: string | undefined,
  targets: readonly IntegrationTarget[],
  commandType: string,
) {
  if (!key) throw new AppError('IDEMPOTENCY_KEY_REQUIRED', '写请求必须携带 Idempotency-Key');
  if (!/^[A-Za-z0-9:_-]{1,100}$/.test(key)) throw new AppError('VALIDATION_FAILED', 'Idempotency-Key 格式不合法');
  let completed = false;
  try {
    const items = await runIntegrationBatch(deps, ctx, key, targets, commandType);
    completed = true;
    return await projectBatchReceipt(deps.db, ctx, async (tx) => ({
      items: await filterIntegrationBatch(tx, deps, ctx, items),
    }));
  } catch (error) {
    if (completed && exemptProjectionDenial(error)) throw error;
    if (error instanceof AppError && error.status < 500) throw error;
    const failure = classifyCommandFailure(error, 'commit');
    await recordCommandFailure(deps.db, ctx, key, failure);
    throw failureResponse(error, failure, key);
  }
}

async function runIntegrationBatch(
  deps: TenantRouteDeps,
  ctx: BusinessContext,
  key: string,
  targets: readonly IntegrationTarget[],
  commandType: string,
) {
  const fingerprint = { commandType, targets, revision: ctx.expectedRevision };
  const guard = { before: (tx: Tx) => requireIntegrationAction(tx, deps, ctx, 'startBatch') };
  await runCommand(deps.db, ctx, {
    id: keyOf(key, 'manifest'),
    fingerprint,
    guard,
    execute: async () => ({ status: 200, body: { id: key } }),
  });
  const missing = new Error('批次未完成');
  const saved = await replayAfterFailure(
    deps.db,
    ctx.tenantId,
    {
      ctx,
      commandId: key,
      requestHash: commandHash(ctx.userId, fingerprint),
    },
    missing,
    guard,
  ).catch((error: unknown) => {
    if (error !== missing) throw error;
  });
  const items: Item[] = [];
  if (!saved) {
    for (const { id, revision } of targets) {
      const targetCtx = { ...ctx, expectedRevision: revision };
      let target: Awaited<ReturnType<typeof integrationCommandTarget>>;
      try {
        const result = await runCommand(deps.db, targetCtx, {
          id: keyOf(key, id),
          fingerprint: { fingerprint, id },
          guard: {
            before: async (tx) => {
              await guard.before(tx);
              target = await integrationCommandTarget(tx, deps, targetCtx, 'startBatch', id, true);
            },
          },
          execute: (tx, commandId) =>
            startBatchTarget(tx, { ...targetCtx, commandId }, id, target.cycle, readProcessRegistrations(deps)),
        });
        items.push(result.body as Item);
      } catch (error) {
        if (!integrationDenied(error)) throw error;
      }
    }
  }
  const result =
    saved ??
    (await runCommand(deps.db, ctx, {
      id: key,
      commandType,
      fingerprint,
      guard,
      execute: async () => ({ status: 200, body: { items } }),
    }));
  return (result.body as { items: Item[] }).items;
}

async function startBatchTarget(
  tx: Tx,
  ctx: BusinessContext,
  id: string,
  cycle: Awaited<ReturnType<typeof integrationCommandTarget>>['cycle'],
  registrations: IntegrationProcessRegistrations,
) {
  try {
    const plan = await tx.transaction((savepoint) =>
      createIntegrationPlan(savepoint, ctx, id, cycle, true, registrations),
    );
    return {
      status: 200 as const,
      body: {
        id,
        revision: plan.revision,
        status: plan.status,
        ...(plan.failures?.length ? { code: 'INTEGRATION_MENTOR_UNAVAILABLE' } : {}),
      },
    };
  } catch (error) {
    if (!(error instanceof RevisionConflictError) && !(error instanceof AppError && error.status === 409)) throw error;
    const code =
      error instanceof AppError
        ? ((error.details as { reason?: string } | undefined)?.reason ?? error.code)
        : 'REVISION_CONFLICT';
    await notifyIntegrationStartFailure(tx, ctx, id, error);
    await insertCommandFailure(tx, commandFailureEntry(ctx, ctx.commandId, classifyCommandFailure(error, 'execute')));
    return { status: 200 as const, body: { id, status: 'failed', code } };
  }
}
