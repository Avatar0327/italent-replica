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

export const ONBOARDING_PLANS: RequiredTable = {
  [`GET ${BASE}/views`]: read('GET /views', list, [visibleScope('views.ts', 'countView')]),
  [`GET ${BASE}/views/:view`]: read('GET /views/:view', list, [visibleScope('views.ts', 'listIntegrationView')]),
  [`GET ${BASE}/plans/:id`]: read('GET /plans/:id', point, [
    // 详情用自足谓词 planVisibleForPlanSql（自带周期与当前任职连接，口径同 planVisibleSql）
    visibleScope('plans-read.ts', 'readIntegrationPlan', 'const visible = planVisibleForPlanSql(scopes, today);'),
  ]),
};
