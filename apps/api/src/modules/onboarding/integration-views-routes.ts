import { withTenant, type Tx } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import { policedSub } from '../../route-policy/index.js';
import type { TenantRouteDeps, TenantRouteModule } from '../../routes.js';
import { tenantOf, type TenantEnv } from '../../tenant-context.js';
import { EMPLOYEE_OBJECT } from '../employment/context.js';
import { projectEmployeeDisplay } from '../employment/employees.js';
import { pageQuery, uuidParam } from '../job/context.js';
import {
  authorizeInTransaction,
  getModuleViewableFieldsInTransaction,
  resolveModuleScopeInTransaction,
} from '../permission/module-access.js';
import {
  allowedIntegrationAction,
  hasUnclosedIntegrationAssessment,
  integrationRemindUsers,
} from './integration-commands.js';
import { integrationCycle, type IntegrationCommandAction } from './integration-commands-access.js';
import { and, eq, onboardingIntegrationPlans as plans, onboardingIntegrationTasks as tasks } from '@italent/db';
import { registerIntegrationCommands } from './integration-commands-routes.js';
import { readIntegrationPlan } from './integration-plans-read.js';
import { SCHEME_FIELDS, SCHEME_SETTINGS } from './integration-schemes-access.js';
import { assertViewFields, projectPlanDetail, projectViewRow } from './integration-views-fields.js';
import { PLAN_OBJECT, PLAN_ROOT, planScopes, planSettings, requirePlanView } from './integration-views-access.js';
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
  const employee = await resolveModuleScopeInTransaction(deps, tenant, tx, EMPLOYEE_OBJECT);
  const scopes = { ...(await planScopes(tx, deps, tenant)), employee, tenantId: tenant.tenantId };
  const fields = await getModuleViewableFieldsInTransaction(deps, tenant, PLAN_OBJECT, tx);
  c.header('Cache-Control', 'private, no-store');
  return { tenant, scopes, fields, today: tenantLocalDate(deps.clock(), tenant.timezone) };
}

async function canViewReminder(tx: Tx, deps: TenantRouteDeps, tenant: ReturnType<typeof tenantOf>) {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  if (!(await authorize({ ...tenant, action: 'admin.other_settings' }))) return false;
  const visible = await getModuleViewableFieldsInTransaction(deps, tenant, SCHEME_SETTINGS, tx);
  if (visible && !visible.has(SCHEME_FIELDS[0])) return false;
  return authorize({ ...tenant, action: 'object.view', resource: SCHEME_SETTINGS, fields: SCHEME_FIELDS });
}

async function employeeDisplayFields(tx: Tx, deps: TenantRouteDeps, tenant: ReturnType<typeof tenantOf>) {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  if (!(await authorize({ ...tenant, action: 'object.view', resource: EMPLOYEE_OBJECT }))) return new Set<string>();
  return getModuleViewableFieldsInTransaction(deps, tenant, EMPLOYEE_OBJECT, tx);
}

async function rowActions(
  tx: Tx,
  deps: TenantRouteDeps,
  tenant: ReturnType<typeof tenantOf>,
  fields: ReadonlySet<string> | undefined,
  view: ViewName,
  rows: Record<string, unknown>[],
) {
  const ctx = { ...tenant, now: deps.clock(), expectedRevision: 0, commandId: '' };
  const start = view === 'not-started';
  if (
    fields &&
    !(start ? ['cycleId', 'id', 'revision', 'status'] : ['id', 'revision', 'status']).every((field) =>
      fields.has(field),
    )
  )
    return rows.map(() => ({}));
  const possible: IntegrationCommandAction[] = start
    ? ['start', 'startBatch']
    : view === 'initiated'
      ? ['terminate', 'restart', 'syncTaskText']
      : ['remind'];
  const allowed = new Set<IntegrationCommandAction>();
  for (const action of possible) if (await allowedIntegrationAction(tx, deps, ctx, action)) allowed.add(action);
  const results: { availableActions: IntegrationCommandAction[]; revision?: number }[] = [];
  for (const row of rows) {
    const actions: IntegrationCommandAction[] = [];
    const cycle = allowed.size ? await integrationCycle(tx, deps, ctx, String(row.cycleId)) : undefined;
    if (cycle?.active) {
      if (start) actions.push(...allowed);
      else if (view === 'initiated') {
        if (row.status === 'active' && allowed.has('terminate')) actions.push('terminate');
        if (row.status === 'active' && allowed.has('syncTaskText')) actions.push('syncTaskText');
        if (
          row.status === 'terminated' &&
          allowed.has('restart') &&
          !(await hasUnclosedIntegrationAssessment(tx, tenant.tenantId, String(row.id)))
        )
          actions.push('restart');
      } else if (row.status === 'open' && allowed.has('remind')) {
        const [task] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.tenantId, tenant.tenantId), eq(tasks.id, String(row.id))));
        const [plan] = task
          ? await tx
              .select()
              .from(plans)
              .where(and(eq(plans.tenantId, tenant.tenantId), eq(plans.id, task.planId)))
          : [];
        if (task && plan && (await integrationRemindUsers(tx, plan, task, cycle.today)).length) actions.push('remind');
      }
    }
    results.push({
      availableActions: actions,
      ...(start && actions.includes('startBatch') && typeof row.employeeRevision === 'number'
        ? { revision: row.employeeRevision }
        : {}),
    });
  }
  return results;
}

export const registerIntegrationViewRoutes: TenantRouteModule = (router, deps) => {
  const module = policedSub(router, INTEGRATION_VIEW_POLICIES, () => new Hono<TenantEnv>());

  module.get('/views', (c) =>
    withTenant(deps.db, tenantOf(c).tenantId, async (tx) => {
      const { tenant, scopes, fields, today } = await viewContext(c, deps, tx);
      const reminderScope = async () => ((await canViewReminder(tx, deps, tenant)) ? scopes.integration : undefined);
      return c.json({
        counts: await countIntegrationViews(tx, tenant.tenantId, scopes, today, fields, reminderScope),
      });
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
      const reminderScope =
        view === 'due-soon' && (await canViewReminder(tx, deps, tenant)) ? scopes.integration : undefined;
      const filters = { today, reminderScope, ...query };
      const result = await listIntegrationView(tx, tenant.tenantId, scopes, view, filters, paging, fields);
      const employeeFields = await employeeDisplayFields(tx, deps, tenant);
      const actions = await rowActions(tx, deps, tenant, fields, view, result.items);
      return c.json({
        items: result.items.map((row, index) => ({
          ...projectViewRow(view, row, fields, employeeFields),
          ...actions[index],
        })),
        total: result.total,
      });
    }),
  );
  module.get('/plans/:id', (c) =>
    withTenant(deps.db, tenantOf(c).tenantId, async (tx) => {
      const id = uuidParam(c);
      const { tenant, scopes, fields, today } = await viewContext(c, deps, tx);
      const detail = await readIntegrationPlan(tx, tenant.tenantId, scopes, id, today);
      const [actions] = await rowActions(tx, deps, tenant, fields, 'initiated', [
        {
          ...detail,
          status: detail.history[0]?.id === detail.id ? detail.status : null,
        },
      ]);
      const taskActions = await rowActions(
        tx,
        deps,
        tenant,
        fields,
        'tasks',
        detail.tasks.map((task) => ({ ...task, cycleId: detail.cycleId })),
      );
      const settings = await planSettings(tx, deps, tenant, scopes.integration, detail);
      const projected = projectPlanDetail(detail, fields, settings);
      const employeeFields = await employeeDisplayFields(tx, deps, tenant);
      return c.json({
        ...projected,
        ...projectEmployeeDisplay({ name: detail.employeeName, code: detail.employeeCode }, employeeFields),
        ...actions,
        tasks: (projected.tasks as Record<string, unknown>[]).map((task, index) => ({
          ...task,
          ...taskActions[index],
        })),
      });
    }),
  );

  router.route(PLAN_ROOT, module);
  registerIntegrationCommands(router, deps);
};
