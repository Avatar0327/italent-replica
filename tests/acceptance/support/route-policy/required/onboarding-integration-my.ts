import type { Evidence, Need, Obligation, RequiredTable } from './types.js';

const BASE = '/api/tenant/onboarding/my/integration';
const OBJECT = 'TenantBase.OnboardingIntegration';
const unit = (role: Evidence['role'], file: string, name: string, anchor: string): Evidence => ({
  role,
  unit: `apps/api/src/modules/onboarding/integration-task-${file}.ts#${name}`,
  anchor,
});

function read(path: string, name: string, scope: Need, anchor: string): Obligation[] {
  const at = [
    unit('call', 'routes', `route:GET /my/integration${path}`, `${name}(tx, tenant, fields`),
    unit('call', 'routes', 'readMine', 'await requireMyIntegrationView(tx, deps, tenant)'),
    unit('impl', 'access', 'requireMyIntegrationView', "action: 'object.view', resource: MY_INTEGRATION"),
    unit('const', 'access', 'MY_INTEGRATION', 'MODULE_OBJECTS.onboardingIntegration.code'),
    unit('scope', 'read', name, anchor),
  ];
  const owner = unit('scope', 'access', 'myPlanOwnerSql', 'link.employee_id = p.employee_id AND link.user_id');
  const delegate = unit('scope', 'access', 'myDelegationSql', 'a.task_id = t.id AND a.user_id');
  const evidence = path === '/plans/:id' ? [...at, owner] : [...at, owner, delegate];
  return [
    {
      perm: `obj:${OBJECT}:view`,
      need: scope,
      facts: ['object:object.* 动作', `objectOp:${OBJECT}:view`],
      at: evidence,
    },
    ...(scope.guard ? [{ perm: `guard:${scope.guard}`, at: evidence }] : []),
  ];
}

export const ONBOARDING_INTEGRATION_MY: RequiredTable = {
  [`GET ${BASE}/plans`]: read(
    '/plans',
    'listMyIntegration',
    { scope: 'list', predicate: 'onboarding.listMyIntegration' },
    'AND inbox.active',
  ),
  [`GET ${BASE}/plans/:id`]: read(
    '/plans/:id',
    'readMyIntegrationPlan',
    { scope: 'guard', guard: 'onboarding.readMyIntegrationPlan' },
    'AND t.employee_visible',
  ),
  [`GET ${BASE}/tasks/:id`]: read(
    '/tasks/:id',
    'readMyIntegrationTask',
    { scope: 'guard', guard: 'onboarding.readMyIntegrationTask' },
    'AND ((t.employee_visible AND',
  ),
};
