import { withdrawObligations } from './onboarding-integration-process.js';
import type { Evidence, Need, Obligation, RequiredTable } from './types.js';

const BASE = '/api/tenant/onboarding/integration';
const PLAN = 'TenantBase.OnboardingIntegration';
const RECORD = 'TenantBase.EmploymentRecord';
const need: Need = { scope: 'guard', guard: 'onboarding.integrationCommandTarget' };

const unit = (role: Evidence['role'], file: string, name: string, anchor: string): Evidence => ({
  role,
  unit: `apps/api/src/modules/onboarding/integration-${file}.ts#${name}`,
  anchor,
});

function commands(key: string, action: string, button: string, level: string, operation: string): Obligation[] {
  const batch = action === 'startBatch';
  const at = [
    unit(
      'call',
      'commands-routes',
      `route:POST ${key}`,
      batch ? 'startIntegrationBatch(deps, ctx,' : `writeIntegration(c, deps, '${action}'`,
    ),
    batch
      ? unit('call', 'commands-batch', 'runIntegrationBatch', "requireIntegrationAction(tx, deps, ctx, 'startBatch')")
      : unit('call', 'commands-routes', 'writeIntegration', 'await requireIntegrationAction(tx, deps, ctx, action)'),
    unit('scope', 'commands-access', 'integrationCycle', 'const visible = planVisibleSql(scope)'),
  ];
  const evidence = [
    ...at,
    unit('impl', 'commands-access', 'requireIntegrationAction', 'await requireObjectWrite(authorize, ctx,'),
    unit('const', 'commands-access', 'integrationActions', `['${button}', '${level}', '${operation}']`),
  ];
  return [
    {
      perm: `obj:${RECORD}:view`,
      facts: ['object:object.* 动作', `objectOp:${RECORD}:view`],
      need,
      at: [
        ...at,
        unit('impl', 'views-access', 'requirePlanView', "action: 'object.view', resource: EMPLOYMENT_OBJECT"),
      ],
    },
    {
      perm: `obj:${PLAN}:view`,
      need,
      facts: [`objectOp:${PLAN}:view`],
      at: [...at, unit('impl', 'views-access', 'requirePlanView', "action: 'object.view', resource: PLAN_OBJECT")],
    },
    { perm: `obj:${PLAN}:${operation}`, need, facts: ['object:requireObjectWrite（对象写操作权）'], at: evidence },
    { perm: 'guard:onboarding.integrationCommandTarget', at },
    ...(action === 'terminate'
      ? withdrawObligations(
          [unit('call', 'commands-routes', 'terminatedIntegration', 'closeProcessRegistrations(deps)')],
          [
            unit(
              'call',
              'process-lifecycle',
              'closeBoundIntegrationProcess',
              'return withdrawBoundIntegrationProcess(tx, ctx, { plan, task, binding, adapter }, reason);',
            ),
            unit(
              'impl',
              'process-lifecycle',
              'withdrawBoundIntegrationProcess',
              'await adapter.close(savepoint, ctx, binding, reason)',
            ),
          ],
        )
      : []),
    {
      perm: `btn:${PLAN}#BE16.${button}@${level}`,
      facts: ['button:buttonResource', 'button:object.button'],
      at: [...evidence, unit('impl', 'commands-access', 'requireIntegrationAction', "action: 'object.button'")],
    },
  ];
}

export const ONBOARDING_INTEGRATION_COMMANDS: RequiredTable = {
  [`POST ${BASE}/plans`]: commands('/plans', 'start', 'IntegrationStart', 'list_row', 'create'),
  [`POST ${BASE}/plans/start-batch`]: commands(
    '/plans/start-batch',
    'startBatch',
    'IntegrationStartBatch',
    'list',
    'create',
  ),
  [`POST ${BASE}/plans/:id/terminate`]: commands(
    '/plans/:id/terminate',
    'terminate',
    'IntegrationTerminate',
    'detail',
    'update',
  ),
  [`POST ${BASE}/plans/:id/restart`]: commands(
    '/plans/:id/restart',
    'restart',
    'IntegrationRestart',
    'detail',
    'update',
  ),
  [`POST ${BASE}/plans/:id/sync-task-text`]: commands(
    '/plans/:id/sync-task-text',
    'syncTaskText',
    'IntegrationSyncTaskText',
    'detail',
    'update',
  ),
  [`POST ${BASE}/tasks/:id/remind`]: commands('/tasks/:id/remind', 'remind', 'IntegrationRemind', 'detail', 'update'),
};
