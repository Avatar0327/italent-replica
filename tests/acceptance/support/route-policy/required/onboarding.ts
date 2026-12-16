/** BE-16 16b-0。任务池为租户级任职设置，配置字段与管理员能力在命令内再次复核。 */
import { ONBOARDING_COLLECTION } from './onboarding-collection.js';
import { ONBOARDING_MATERIAL } from './onboarding-material.js';
import { ONBOARDING_MATERIAL_WORK } from './onboarding-material-work.js';
import { PREPARATION_REQUIRED } from './onboarding-preparation.js';
import { ONBOARDING_PREP_WORK } from './onboarding-prep-work.js';
import { ONBOARDING_TASKS } from './onboarding-tasks.js';
import { ONBOARDING_WELCOME } from './onboarding-welcome.js';
import type { Evidence, Obligation, RequiredTable } from './types.js';
import { ONBOARDING_PLANS } from './onboarding-plans.js';
import { ONBOARDING_INTEGRATION_COMMANDS } from './onboarding-integration-commands.js';
import { ONBOARDING_INTEGRATION_MY } from './onboarding-integration-my.js';
import { ONBOARDING_SCHEMES } from './onboarding-schemes.js';
import { ONBOARDING_CODES } from './onboarding-codes.js';

const BASE = '/api/tenant/onboarding/integration/task-pool';
const ROUTES = 'apps/api/src/modules/onboarding/integration-pool-routes.ts';
const ACCESS = 'apps/api/src/modules/onboarding/integration-pool-access.ts';
const SETTINGS = 'TenantBase.EmploymentSettings';
const NONE = { scope: 'none' } as const;
const SETTINGS_CONST: Evidence = {
  role: 'const',
  unit: `${ACCESS}#POOL_SETTINGS`,
  anchor: 'MODULE_OBJECTS.employmentSettings.code',
};
const ALIAS_CONST: Evidence = {
  role: 'const',
  unit: `${ACCESS}#POOL_WRITE_ALIAS`,
  anchor: "'tenant.employment.configuration.write'",
};
const FIELD_CONST: Evidence = {
  role: 'const',
  unit: `${ACCESS}#POOL_FIELDS`,
  anchor: "['integrationTaskPool']",
};
const call = (route: string, anchor: string): Evidence => ({ role: 'call', unit: `${ROUTES}#route:${route}`, anchor });

function read(route: string, anchor: string): Obligation[] {
  const endpoint = call(route, anchor);
  const unit = `${ACCESS}#requirePoolView`;
  return [
    {
      perm: 'admin:other_settings',
      need: NONE,
      facts: ['admin:admin.*'],
      at: [
        endpoint,
        {
          role: 'impl',
          unit,
          anchor: "await requirePermission(authorize, { ...ctx, action: 'admin.other_settings' })",
        },
      ],
    },
    {
      perm: `obj:${SETTINGS}:view`,
      need: NONE,
      facts: ['object:object.* 动作', `objectOp:${SETTINGS}:view`],
      at: [
        endpoint,
        { role: 'impl', unit, anchor: "action: 'object.view', resource: POOL_SETTINGS, fields: POOL_FIELDS" },
        SETTINGS_CONST,
        FIELD_CONST,
      ],
    },
  ];
}

function actions(route: string, operation: 'create' | 'update'): Obligation {
  return {
    perm: `obj:${SETTINGS}:${operation}`,
    purpose: 'disclosure:availableActions',
    need: NONE,
    at: [
      call(route, `await poolAvailableActions(authorize, tenant, '${operation}')`),
      {
        role: 'impl',
        unit: `${ACCESS}#poolAvailableActions`,
        anchor: 'resource: POOL_SETTINGS, fields: POOL_FIELDS',
      },
      SETTINGS_CONST,
      FIELD_CONST,
    ],
  };
}

function write(route: string, operation: 'create' | 'update'): Obligation[] {
  const endpoint = call(route, `poolWrite(c, deps, '${operation}'`);
  const guard: Evidence = {
    role: 'call',
    unit: `${ROUTES}#poolWrite`,
    anchor: 'before: (tx) => requirePoolWrite(authorizeInTransaction(deps.authorize, tx), tenant, operation)',
  };
  return [
    {
      perm: 'admin:other_settings',
      need: NONE,
      facts: ['admin:tenant.employment.configuration'],
      at: [
        endpoint,
        guard,
        {
          role: 'impl',
          unit: `${ACCESS}#requirePoolWrite`,
          anchor: 'await requirePermission(authorize, { ...ctx, action: POOL_WRITE_ALIAS, resource: POOL_SETTINGS })',
        },
        ALIAS_CONST,
      ],
    },
    {
      perm: `obj:${SETTINGS}:${operation}`,
      need: NONE,
      facts: ['object:requireObjectWrite（对象写操作权）'],
      at: [
        endpoint,
        guard,
        {
          role: 'impl',
          unit: `${ACCESS}#requirePoolWrite`,
          anchor: 'objectCode: POOL_SETTINGS, operation, payload: { integrationTaskPool: true }',
        },
        SETTINGS_CONST,
      ],
    },
  ];
}

/** F-087〔21〕：两条视图路由均在分页、计数前按方案设置权决定是否适用实际提醒窗口。 */
function planViews(): RequiredTable {
  const table = { ...ONBOARDING_PLANS };
  const file = 'apps/api/src/modules/onboarding/integration-views';
  const need = { scope: 'list', predicate: 'onboarding.reminderVisibleSql' } as const;
  const purpose = 'disclosure:reminder';
  const check = (anchor: string): Evidence => ({ role: 'impl', unit: `${file}-routes.ts#canViewReminder`, anchor });
  for (const route of ['GET /views', 'GET /views/:view']) {
    const key = route.replace('GET ', 'GET /api/tenant/onboarding/integration');
    const at: Evidence[] = [
      { role: 'call', unit: `${file}-routes.ts#route:${route}`, anchor: 'await canViewReminder(tx, deps, tenant)' },
      { role: 'scope', unit: `${file}.ts#source`, anchor: 'reminderVisibleSql(query.reminderScope)' },
      { role: 'scope', unit: `${file}.ts#reminderVisibleSql`, anchor: 'scopeSql(scope,' },
    ];
    table[key] = [
      ...table[key]!,
      {
        perm: 'guard:onboarding.canViewReminder',
        purpose,
        need,
        facts: ['admin:admin.*'],
        at: [...at, check("action: 'admin.other_settings'")],
      },
      {
        perm: `obj:${SETTINGS}:view`,
        purpose,
        need,
        facts: ['object:object.* 动作'],
        at: [
          ...at,
          check("action: 'object.view', resource: SCHEME_SETTINGS, fields: SCHEME_FIELDS"),
          check('visible.has(SCHEME_FIELDS[0])'),
        ],
      },
    ];
  }
  return table;
}

export const ONBOARDING: RequiredTable = {
  ...ONBOARDING_COLLECTION,
  ...PREPARATION_REQUIRED,
  ...ONBOARDING_TASKS,
  ...ONBOARDING_PREP_WORK,
  ...ONBOARDING_SCHEMES,
  ...ONBOARDING_CODES,
  ...planViews(),
  ...ONBOARDING_INTEGRATION_COMMANDS,
  ...ONBOARDING_INTEGRATION_MY,
  ...ONBOARDING_MATERIAL,
  ...ONBOARDING_MATERIAL_WORK,
  ...ONBOARDING_WELCOME,
  [`GET ${BASE}/categories`]: read(
    'GET /categories',
    'await requirePoolView(authorizeInTransaction(deps.authorize, tx), tenantOf(c))',
  ),
  [`GET ${BASE}`]: [...read('GET /', 'await requirePoolView(authorize, tenant)'), actions('GET /', 'create')],
  [`GET ${BASE}/:id`]: [...read('GET /:id', 'await requirePoolView(authorize, tenant)'), actions('GET /:id', 'update')],
  [`POST ${BASE}`]: write('POST /', 'create'),
  [`PATCH ${BASE}/:id`]: write('PATCH /:id', 'update'),
  [`DELETE ${BASE}/:id`]: write('DELETE /:id', 'update'),
};
