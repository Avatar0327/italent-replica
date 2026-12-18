import { withTenant, type Tx } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { z } from 'zod';
import { Hono, type Context } from 'hono';
import { policedSub } from '../../route-policy/index.js';
import type { TenantRouteDeps, TenantRouteModule } from '../../routes.js';
import { tenantOf, type TenantContext, type TenantEnv } from '../../tenant-context.js';
import { pageQuery, parseBody, revision, uuidParam } from '../job/context.js';
import { completeIntegrationForm } from './integration-task-complete.js';
import { requireMyIntegrationView } from './integration-task-access.js';
import { MY_INTEGRATION_POLICIES } from './integration-task-policy.js';
import { launchProcessRegistrations } from './integration-process-registry.js';
import { listMyIntegration, readMyIntegrationPlan, readMyIntegrationTask } from './integration-task-read.js';

type Read = (
  tx: Tx,
  tenant: TenantContext & { today: string },
  fields: ReadonlySet<string> | undefined,
) => Promise<unknown>;

async function readMine(context: Context<TenantEnv>, deps: TenantRouteDeps, read: Read) {
  const tenant = tenantOf(context);
  context.header('Cache-Control', 'private, no-store');
  const result = await withTenant(deps.db, tenant.tenantId, async (tx) => {
    const fields = await requireMyIntegrationView(tx, deps, tenant);
    return read(tx, { ...tenant, today: tenantLocalDate(deps.clock(), tenant.timezone) }, fields);
  });
  return context.json(result);
}

export const registerMyIntegrationRoutes: TenantRouteModule = (router, deps) => {
  const module = policedSub(router, MY_INTEGRATION_POLICIES, () => new Hono<TenantEnv>());
  module.get('/my/integration/plans', (context) =>
    readMine(context, deps, (tx, tenant, fields) => listMyIntegration(tx, tenant, fields, pageQuery(context))),
  );
  module.get('/my/integration/plans/:id', (context) =>
    readMine(context, deps, (tx, tenant, fields) =>
      readMyIntegrationPlan(tx, tenant, fields, uuidParam(context), pageQuery(context)),
    ),
  );
  module.get('/my/integration/tasks/:id', (context) =>
    readMine(context, deps, (tx, tenant, fields) => readMyIntegrationTask(tx, tenant, fields, uuidParam(context))),
  );
  module.post('/my/integration/tasks/:id/complete', async (context) => {
    const tenant = tenantOf(context);
    const expectedRevision = revision(context);
    const { values } = await parseBody(context, z.strictObject({ values: z.record(z.string(), z.unknown()) }));
    const result = await completeIntegrationForm(
      deps,
      { ...tenant, now: deps.clock(), commandId: '', expectedRevision },
      uuidParam(context),
      context.req.header('idempotency-key'),
      values,
      launchProcessRegistrations(deps),
    );
    return context.json(result.body, result.status);
  });
  router.route('/api/tenant/onboarding', module);
};
