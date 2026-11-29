import { withTenant, type Tx } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import { policedSub } from '../../route-policy/index.js';
import type { TenantRouteDeps, TenantRouteModule } from '../../routes.js';
import { tenantOf, type TenantEnv } from '../../tenant-context.js';
import { pageQuery, uuidParam } from '../job/context.js';
import { authorizeInTransaction, getModuleViewableFieldsInTransaction } from '../permission/module-access.js';
import { readIntegrationPlan } from './integration-plans-read.js';
import { assertViewFields, projectPlanDetail, projectViewRow } from './integration-views-fields.js';
import { PLAN_OBJECT, PLAN_ROOT, planScopes, requirePlanView } from './integration-views-access.js';
import { INTEGRATION_VIEW_POLICIES } from './integration-views-policy.js';
import {
  countIntegrationViews,
  listIntegrationView,
  TASK_STATUSES,
  VIEW_NAMES,
  type ViewName,
} from './integration-views.js';

const day = z.iso.date();
const filters = z.strictObject({
  stageKey: z.uuid().optional(),
  status: z.enum(TASK_STATUSES).optional(),
  dueFrom: day.optional(),
  dueTo: day.optional(),
});

function parseFilters(c: Context<TenantEnv>) {
  // 分页参数由 pageQuery 单独校验，其余未知参数一律拒绝。
  const { page: _page, pageSize: _pageSize, ...rest } = c.req.query();
  const parsed = filters.safeParse(rest);
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', '视图筛选参数不合法');
  return parsed.data;
}

async function viewContext(c: Context<TenantEnv>, deps: TenantRouteDeps, tx: Tx) {
  const tenant = tenantOf(c);
  await requirePlanView(authorizeInTransaction(deps.authorize, tx), tenant);
  const scopes = await planScopes(tx, deps, tenant);
  const fields = await getModuleViewableFieldsInTransaction(deps, tenant, PLAN_OBJECT, tx);
  c.header('Cache-Control', 'private, no-store');
  return { tenant, scopes, fields, today: tenantLocalDate(deps.clock(), tenant.timezone) };
}

export const registerIntegrationViewRoutes: TenantRouteModule = (router, deps) => {
  const module = policedSub(router, INTEGRATION_VIEW_POLICIES, () => new Hono<TenantEnv>());

  module.get('/views', (c) =>
    withTenant(deps.db, tenantOf(c).tenantId, async (tx) => {
      const { tenant, scopes, fields, today } = await viewContext(c, deps, tx);
      return c.json({ counts: await countIntegrationViews(tx, tenant.tenantId, scopes, { today }, fields) });
    }),
  );
  module.get('/views/:view', (c) =>
    withTenant(deps.db, tenantOf(c).tenantId, async (tx) => {
      const view = c.req.param('view') as ViewName;
      if (!VIEW_NAMES.includes(view)) throw new AppError('VALIDATION_FAILED', '未知的融入视图');
      const query = parseFilters(c);
      const paging = pageQuery(c);
      const { tenant, scopes, fields, today } = await viewContext(c, deps, tx);
      assertViewFields(view, query, fields);
      const result = await listIntegrationView(tx, tenant.tenantId, scopes, view, { today, ...query }, paging, fields);
      return c.json({ items: result.items.map((row) => projectViewRow(view, row, fields)), total: result.total });
    }),
  );
  module.get('/plans/:id', (c) =>
    withTenant(deps.db, tenantOf(c).tenantId, async (tx) => {
      const id = uuidParam(c);
      const { tenant, scopes, fields, today } = await viewContext(c, deps, tx);
      const detail = await readIntegrationPlan(tx, tenant.tenantId, scopes, id, today);
      return c.json(projectPlanDetail(detail, fields));
    }),
  );

  router.route(PLAN_ROOT, module);
};
