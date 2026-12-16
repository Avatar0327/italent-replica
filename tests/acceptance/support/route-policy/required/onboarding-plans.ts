import type { Evidence, Need, Obligation, RequiredTable } from './types.js';

const BASE = '/api/tenant/onboarding/integration';
const FILE = 'apps/api/src/modules/onboarding/integration';
const RECORD = 'TenantBase.EmploymentRecord';
const PLAN = 'TenantBase.OnboardingIntegration';
const list: Need = { scope: 'list', predicate: 'onboarding.planVisibleSql' };
const point: Need = { scope: 'point', locator: 'onboarding.readIntegrationPlan' };

const unit = (role: Evidence['role'], file: string, name: string, anchor: string): Evidence => ({
  role,
  unit: `${FILE}-${file}#${name}`,
  anchor,
});
const route = (key: string): Evidence =>
  unit('call', 'views-routes.ts', `route:${key}`, 'await viewContext(c, deps, tx)');
const gate = (anchor: string) => unit('call', 'views-routes.ts', 'viewContext', anchor);
const scopes = unit(
  'scope',
  'views-access.ts',
  'planScopes',
  'resolveModuleScopeInTransaction(deps, ctx, tx, EMPLOYMENT_OBJECT),' +
    ' resolveModuleScopeInTransaction(deps, ctx, tx, PLAN_OBJECT)',
);
const planObject = unit('const', 'views-access.ts', 'PLAN_OBJECT', 'MODULE_OBJECTS.onboardingIntegration.code');
const viewImpl = (resource: string) =>
  unit('impl', 'views-access.ts', 'requirePlanView', `action: 'object.view', resource: ${resource}`);
const visibleScope = (
  file: string,
  name: string,
  anchor = 'const visible = planVisibleSql(scopes);',
  role: Evidence['role'] = 'scope',
) => unit(role, file, name, anchor);

function read(key: string, need: Need, scopeAt: readonly Evidence[]): Obligation[] {
  const at = (resource: string): Evidence[] => [
    route(key),
    gate('await requirePlanView(authorizeInTransaction(deps.authorize, tx), tenant)'),
    viewImpl(resource),
    planObject,
    scopes,
    gate('await resolveModuleScopeInTransaction(deps, tenant, tx, EMPLOYEE_OBJECT)'),
    ...scopeAt,
  ];
  return [
    {
      perm: `obj:${RECORD}:view`,
      need,
      facts: ['object:object.* 动作', `objectOp:${RECORD}:view`],
      at: at('EMPLOYMENT_OBJECT'),
    },
    { perm: `obj:${PLAN}:view`, need, facts: ['object:object.* 动作', `objectOp:${PLAN}:view`], at: at('PLAN_OBJECT') },
  ];
}

function availableActions(key: string, need: Need, scopeAt: Evidence): Obligation[] {
  const buttons = [
    ['terminate', 'IntegrationTerminate', 'detail', 'update'],
    ['restart', 'IntegrationRestart', 'detail', 'update'],
    ['syncTaskText', 'IntegrationSyncTaskText', 'detail', 'update'],
    ['remind', 'IntegrationRemind', 'detail', 'update'],
    ...(key === 'GET /views/:view'
      ? [
          ['start', 'IntegrationStart', 'list_row', 'create'],
          ['startBatch', 'IntegrationStartBatch', 'list', 'create'],
        ]
      : []),
  ];
  const at = [
    route(key),
    unit('call', 'views-routes.ts', 'rowActions', 'await allowedIntegrationAction(tx, deps, ctx, action)'),
    unit('call', 'commands.ts', 'allowedIntegrationAction', 'await requireIntegrationAction(tx, deps, ctx, action)'),
    scopeAt,
  ];
  return buttons.flatMap(([action, button, level, operation]) => {
    const purpose = `disclosure:${action}` as const;
    return [
      {
        perm: `obj:${PLAN}:${operation}`,
        purpose,
        need,
        at: [
          ...at,
          unit('impl', 'commands-access.ts', 'requireIntegrationAction', 'await requireObjectWrite(authorize, ctx,'),
        ],
      },
      {
        perm: `btn:${PLAN}#BE16.${button}@${level}`,
        purpose,
        need,
        facts: ['button:buttonResource', 'button:object.button'],
        at: [
          ...at,
          unit('impl', 'commands-access.ts', 'requireIntegrationAction', "action: 'object.button'"),
          unit('const', 'commands-access.ts', 'integrationActions', `['${button}', '${level}', '${operation}']`),
        ],
      },
    ];
  });
}

const listScopeAt = visibleScope('views.ts', 'listIntegrationView');
const planScopeAt = visibleScope(
  'plans-read.ts',
  'readIntegrationPlan',
  'const visible = planVisibleForPlanSql(scopes, today);',
);

function planSettings(key: 'scheme' | 'pool'): Obligation[] {
  const purpose = `disclosure:${key}` as const;
  const call = unit(
    'call',
    'views-routes.ts',
    'route:GET /plans/:id',
    'await planSettings(tx, deps, tenant, scopes.integration, detail)',
  );
  const check = (anchor: string) => unit('impl', 'views-access.ts', 'planSettings', anchor);
  const scheme = key === 'scheme';
  const need: Need = scheme ? { scope: 'guard', guard: 'onboarding.requireSchemeOrgs' } : { scope: 'none' };
  const scope = scheme
    ? [
        unit('scope', 'views-access.ts', 'planSettings', 'requireSchemeOrgs(scope, orgs.data)'),
        unit(
          'scope',
          'views-access.ts',
          'planSettings',
          'await requirePlanSchemeScope(tx, ctx.tenantId, scope, detail.schemeId)',
        ),
        unit('scope', 'schemes-read.ts', 'requirePlanSchemeScope', 'visible(scope)'),
      ]
    : [];
  return [
    {
      perm: 'guard:onboarding.planSettings',
      purpose,
      need,
      facts: ['admin:admin.*'],
      at: [call, check("action: 'admin.other_settings'"), ...scope],
    },
    ...(scheme ? [{ perm: 'guard:onboarding.requireSchemeOrgs', purpose, need, at: [call, ...scope] }] : []),
    {
      perm: 'obj:TenantBase.EmploymentSettings:view',
      purpose,
      need,
      facts: ['object:object.* 动作'],
      at: [
        call,
        check("action: 'object.view', resource: SCHEME_SETTINGS, fields"),
        check(scheme ? 'await canView(SCHEME_FIELDS)' : 'await canView(POOL_FIELDS)'),
        unit('const', 'schemes-access.ts', 'SCHEME_SETTINGS', 'MODULE_OBJECTS.employmentSettings.code'),
        scheme
          ? unit('const', 'schemes-access.ts', 'SCHEME_FIELDS', "['integrationSchemes']")
          : unit('const', 'pool-access.ts', 'POOL_FIELDS', "['integrationTaskPool']"),
        ...scope,
      ],
    },
  ];
}

function employeeDisplay(key: string, need: Need, scopeAt: Evidence): Obligation[] {
  return [
    {
      perm: 'obj:TenantBase.Employee:view',
      purpose: 'disclosure:employeeDisplay',
      need,
      facts: [],
      note: 'F-585：员工字段权只决定可见行的展示字段，由显式披露义务和事务内授权锚点核验。',
      at: [
        unit('call', 'views-routes.ts', `route:${key}`, 'await employeeDisplayFields(tx, deps, tenant)'),
        unit('impl', 'views-routes.ts', 'employeeDisplayFields', "action: 'object.view', resource: EMPLOYEE_OBJECT"),
        unit(
          'impl',
          'views-routes.ts',
          'employeeDisplayFields',
          'getModuleViewableFieldsInTransaction(deps, tenant, EMPLOYEE_OBJECT, tx)',
        ),
        scopeAt,
      ],
    },
  ];
}

export const ONBOARDING_PLANS: RequiredTable = {
  [`GET ${BASE}/views`]: read('GET /views', list, [visibleScope('views.ts', 'countView')]),
  [`GET ${BASE}/views/:view`]: [
    ...read('GET /views/:view', list, [listScopeAt]),
    ...employeeDisplay('GET /views/:view', list, listScopeAt),
    ...availableActions('GET /views/:view', list, listScopeAt),
  ],
  [`GET ${BASE}/plans/:id`]: [
    ...read('GET /plans/:id', point, [planScopeAt]),
    ...planSettings('pool'),
    ...planSettings('scheme'),
    ...employeeDisplay('GET /plans/:id', point, planScopeAt),
    ...availableActions('GET /plans/:id', point, planScopeAt),
  ],
};
