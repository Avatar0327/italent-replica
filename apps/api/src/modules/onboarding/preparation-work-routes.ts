import { createHash } from 'node:crypto';
import { withTenant } from '@italent/db';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { runCommand } from '../../commands.js';
import { AppError } from '../../errors.js';
import { policedSub } from '../../route-policy/index.js';
import type { TenantRouteDeps, TenantRouteModule } from '../../routes.js';
import { tenantOf, type TenantEnv } from '../../tenant-context.js';
import type { EmploymentContext } from '../employment/types.js';
import { pageQuery, parseBody, revision, uuidParam } from '../job/context.js';
import { listMyPreparations } from './preparation-launch-read.js';
import { completePreparation } from './preparation-work.js';
import {
  requirePreparationEntryWrite,
  requirePreparationHandler,
  requirePreparationView,
  requirePreparationTarget,
} from './preparation-work-access.js';
import { PREPARATION_WORK_POLICIES } from './preparation-work-policy.js';
import { listEntryPreparations } from './preparation-work-view.js';
import { remindEntryPreparations, startEntryPreparations } from './preparation-remind.js';

const uuid = z.uuid().transform((id) => id.toLowerCase());
const itemsInput = z.strictObject({ itemIds: z.array(uuid).min(1).max(100) });
const values = z.record(z.string().max(100), z.string().max(500));
const completeInput = z.strictObject({ values });
const batchInput = z
  .strictObject({
    targets: z
      .array(z.strictObject({ id: uuid }))
      .min(1)
      .max(100),
    values,
  })
  .refine(({ targets }) => new Set(targets.map(({ id }) => id)).size === targets.length, '批量目标不得重复');

type Ctx = Context<TenantEnv>;
const context = (c: Ctx, deps: TenantRouteDeps, expectedRevision = 0): EmploymentContext => ({
  ...tenantOf(c),
  now: deps.clock(),
  commandId: '',
  expectedRevision,
});

async function readEntry(c: Ctx, deps: TenantRouteDeps) {
  const id = uuidParam(c, 'businessId');
  const ctx = context(c, deps);
  const dto = await withTenant(deps.db, ctx.tenantId, async (tx) => {
    const { stage, businessRevision } = await requirePreparationTarget(tx, deps, ctx, id, 'read');
    return {
      businessId: id,
      businessRevision,
      caseRevision: stage.revision,
      items: await listEntryPreparations(tx, deps, ctx, stage.id),
    };
  });
  c.header('Cache-Control', 'private, no-store');
  return c.json(dto);
}

async function entryCommand(c: Ctx, deps: TenantRouteDeps, action: 'start' | 'remind') {
  const id = uuidParam(c, 'businessId');
  const { itemIds } = await parseBody(c, itemsInput);
  const ctx = context(c, deps, revision(c));
  let target: Awaited<ReturnType<typeof requirePreparationTarget>>;
  const result = await runCommand(deps.db, ctx, {
    id: c.req.header('idempotency-key'),
    fingerprint: { action: `preparation.${action}`, id, itemIds, revision: ctx.expectedRevision },
    guard: {
      before: async (tx) => {
        await requirePreparationEntryWrite(tx, deps, ctx, action);
        target = await requirePreparationTarget(tx, deps, ctx, id, 'write');
      },
    },
    execute: async (tx, commandId) => {
      const run = { ...ctx, commandId, scope: target.scope };
      const ref = {
        caseId: target.stage.id,
        caseRevision: target.stage.revision,
        employeeId: target.stage.employeeId,
        businessId: id,
        businessRevision: ctx.expectedRevision,
      };
      const items =
        action === 'start'
          ? await startEntryPreparations(tx, run, ref, 'manual', itemIds)
          : await remindEntryPreparations(tx, run, ref, itemIds);
      return { status: 200, body: { items } };
    },
  });
  return c.json(result.body, 200);
}

async function readMine(c: Ctx, deps: TenantRouteDeps) {
  const ctx = context(c, deps);
  const page = pageQuery(c);
  const taskId = c.req.param('id') === undefined ? undefined : uuidParam(c);
  const items = await withTenant(deps.db, ctx.tenantId, async (tx) => {
    await requirePreparationView(tx, deps, ctx);
    return listMyPreparations(tx, ctx.tenantId, ctx.userId, page, taskId);
  });
  c.header('Cache-Control', 'private, no-store');
  if (taskId === undefined) return c.json({ items });
  if (!items[0]) throw new AppError('NOT_FOUND', '待办不存在');
  return c.json(items[0]);
}

async function completeOne(c: Ctx, deps: TenantRouteDeps) {
  const id = uuidParam(c);
  const input = await parseBody(c, completeInput);
  const ctx = context(c, deps, revision(c));
  const result = await runCommand(deps.db, ctx, {
    id: c.req.header('idempotency-key'),
    fingerprint: { action: 'preparation.complete', id, values: input.values, revision: ctx.expectedRevision },
    guard: { before: (tx) => requirePreparationHandler(tx, deps, ctx, 'complete', input.values) },
    execute: async (tx, commandId) => ({
      status: 200,
      body: await completePreparation(tx, { ...ctx, commandId }, id, input.values, ctx.expectedRevision),
    }),
  });
  const body = result.body as { revision: number };
  c.header('ETag', `"${body.revision}"`);
  return c.json(body, 200);
}

const childCommand = (parent: string, id: string) =>
  'be16-prep:' +
  createHash('sha256')
    .update(JSON.stringify([parent, id]))
    .digest('hex');

/** 批量办理：整批一条命令，逐条在子事务内办理；失败条目回执原因，非本人受托条目按不存在丢弃。 */
async function completeBatch(c: Ctx, deps: TenantRouteDeps) {
  const input = await parseBody(c, batchInput);
  const ctx = context(c, deps, revision(c));
  if (ctx.expectedRevision !== 0) throw new AppError('REVISION_CONFLICT', '批量命令版本必须为 0');
  const key = c.req.header('idempotency-key');
  const result = await runCommand(deps.db, ctx, {
    id: key,
    fingerprint: { action: 'preparation.complete-batch', input },
    guard: { before: (tx) => requirePreparationHandler(tx, deps, ctx, 'batch', input.values) },
    execute: async (tx, commandId) => {
      const items: object[] = [];
      for (const { id } of input.targets) {
        const child = { ...ctx, commandId: childCommand(commandId, id) };
        try {
          const done = await tx.transaction((nested) => completePreparation(nested, child, id, input.values, null));
          items.push({ id, revision: done.revision, status: done.status });
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          if (error.status === 404 || error.status === 403) continue;
          const reason = (error.details as { reason?: string } | undefined)?.reason;
          items.push({ id, status: 'failed', code: reason ?? error.code });
        }
      }
      return { status: 202, body: { items } };
    },
  });
  return c.json(result.body, 202);
}

export const registerPreparationWork: TenantRouteModule = (router, deps) => {
  const module = policedSub(router, PREPARATION_WORK_POLICIES, () => new Hono<TenantEnv>());
  module.get('/entries/:businessId/preparations', (c) => readEntry(c, deps));
  module.post('/entries/:businessId/preparations/start', (c) => entryCommand(c, deps, 'start'));
  module.post('/entries/:businessId/preparations/remind', (c) => entryCommand(c, deps, 'remind'));
  module.get('/my/preparations', (c) => readMine(c, deps));
  module.get('/my/preparations/:id', (c) => readMine(c, deps));
  module.post('/my/preparations/complete-batch', (c) => completeBatch(c, deps));
  module.post('/my/preparations/:id/complete', (c) => completeOne(c, deps));
  router.route('/api/tenant/onboarding', module);
};
