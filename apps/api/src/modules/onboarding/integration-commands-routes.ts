import { insertCommandFailure } from '@italent/db';
import { classifyCommandFailure, commandFailureEntry } from '../../audit/failures.js';
import { AppError } from '../../errors.js';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { runCommand } from '../../commands.js';
import { policedSub } from '../../route-policy/index.js';
import type { TenantRouteDeps, TenantRouteModule } from '../../routes.js';
import { tenantOf, type TenantEnv } from '../../tenant-context.js';
import { normalizedUuid } from '../employment/fields.js';
import { parseBody, requireNew, revision, uuidParam } from '../job/context.js';
import {
  integrationCommandTarget,
  notifyIntegrationStartFailure,
  executeIntegrationCommand,
  visibleIntegrationTarget,
  withdrawIntegrationAssessments,
} from './integration-commands.js';
import { requireIntegrationAction, type IntegrationCommandAction } from './integration-commands-access.js';
import { startIntegrationBatch } from './integration-commands-batch.js';
import { INTEGRATION_COMMAND_POLICIES } from './integration-commands-policy.js';
import { PLAN_ROOT } from './integration-views-access.js';
import { closeIntegrationProcesses } from './integration-process-close.js';
import { closeProcessRegistrations, readProcessRegistrations } from './integration-process-registry.js';

export const integrationCommandPaths = {
  start: '/plans',
  startBatch: '/plans/start-batch',
  terminate: '/plans/:id/terminate',
  restart: '/plans/:id/restart',
  syncTaskText: '/plans/:id/sync-task-text',
  remind: '/tasks/:id/remind',
} as const;

const startInput = z.strictObject({ staffId: normalizedUuid });
const empty = z.strictObject({});
const targetsInput = z.strictObject({
  targets: z
    .array(z.strictObject({ id: normalizedUuid, revision: z.int().min(1) }))
    .min(1)
    .max(100)
    .refine((items) => new Set(items.map(({ id }) => id)).size === items.length, '目标不能重复'),
});
const writeContext = (c: Context<TenantEnv>, deps: TenantRouteDeps) => ({
  ...tenantOf(c),
  now: deps.clock(),
  commandId: '',
  expectedRevision: revision(c),
});

/** 终止后收口：先撤回在途考核，再按原业务入口收口融入办理任务（F-617 §5）。 */
async function terminatedIntegration(...args: Parameters<typeof withdrawIntegrationAssessments>) {
  const [tx, deps, ctx, planId] = args;
  await withdrawIntegrationAssessments(...args);
  await closeIntegrationProcesses(tx, ctx, planId, closeProcessRegistrations(deps), 'terminate');
}

export const integrationCommandType = (action: IntegrationCommandAction) =>
  `POST ${PLAN_ROOT}${integrationCommandPaths[action]}`;

async function writeIntegration(
  c: Context<TenantEnv>,
  deps: TenantRouteDeps,
  action: Exclude<IntegrationCommandAction, 'startBatch'>,
  after?: typeof withdrawIntegrationAssessments,
) {
  const ctx = writeContext(c, deps);
  const input =
    action === 'start'
      ? await parseBody(c, startInput)
      : action === 'syncTaskText'
        ? await parseBody(c, targetsInput)
        : c.req.header('content-type')
          ? await parseBody(c, empty)
          : {};
  const id = 'staffId' in input ? input.staffId : uuidParam(c);
  if (action === 'start') requireNew(ctx);
  const commandType = integrationCommandType(action);
  let target: Awaited<ReturnType<typeof integrationCommandTarget>>;
  const result = await runCommand(deps.db, ctx, {
    id: c.req.header('idempotency-key'),
    commandType,
    voidRef: id,
    fingerprint: { commandType, id, input, revision: ctx.expectedRevision },
    guard: {
      before: async (tx) => {
        await requireIntegrationAction(tx, deps, ctx, action);
        target = await integrationCommandTarget(tx, deps, ctx, action, id, true);
      },
      replayed: (tx) => visibleIntegrationTarget(tx, deps, ctx, action, id),
    },
    execute: async (tx, commandId) => {
      const context = { ...ctx, commandId };
      try {
        const result = await executeIntegrationCommand(
          tx,
          context,
          action,
          id,
          target,
          'targets' in input ? input.targets : [],
          readProcessRegistrations(deps),
        );
        await after?.(tx, deps, context, id);
        const { id: resultId, revision, status } = result;
        const mentor = 'failures' in result && result.failures?.length;
        return {
          status: action === 'start' ? 201 : 200,
          body: {
            id: resultId,
            revision,
            status,
            ref: id,
            ...(mentor ? { code: 'INTEGRATION_MENTOR_UNAVAILABLE' } : {}),
          },
        };
      } catch (error) {
        if (!(error instanceof AppError) || !(await notifyIntegrationStartFailure(tx, context, id, error))) throw error;
        await insertCommandFailure(
          tx,
          commandFailureEntry(context, commandId, classifyCommandFailure(error, 'execute')),
        );
        return { status: 409, body: { error: { code: error.code, message: error.message, details: error.details } } };
      }
    },
  });
  if (result.status === 409) return c.json(result.body, 409);
  const {
    id: receiptId,
    revision: currentRevision,
    status,
    code,
  } = result.body as { id: string; revision: number; status: string; code?: string };
  c.header('ETag', `"${currentRevision}"`);
  return c.json({ id: receiptId, revision: currentRevision, status, ...(code ? { code } : {}) }, result.status);
}

export const registerIntegrationCommands: TenantRouteModule = (router, deps) => {
  const module = policedSub(router, INTEGRATION_COMMAND_POLICIES, () => new Hono<TenantEnv>());
  module.post('/plans', (c) => writeIntegration(c, deps, 'start'));
  module.post('/plans/start-batch', async (c) => {
    const ctx = writeContext(c, deps);
    requireNew(ctx);
    const { targets } = await parseBody(c, targetsInput);
    return c.json(
      await startIntegrationBatch(
        deps,
        ctx,
        c.req.header('idempotency-key'),
        targets,
        integrationCommandType('startBatch'),
      ),
    );
  });
  module.post('/plans/:id/terminate', (c) => writeIntegration(c, deps, 'terminate', terminatedIntegration));
  module.post('/plans/:id/restart', (c) => writeIntegration(c, deps, 'restart'));
  module.post('/plans/:id/sync-task-text', (c) => writeIntegration(c, deps, 'syncTaskText'));
  module.post('/tasks/:id/remind', (c) => writeIntegration(c, deps, 'remind'));
  router.route(PLAN_ROOT, module);
};
