import type { Evidence, Need, Obligation, RequiredTable } from './types.js';

const DIR = 'apps/api/src/modules/onboarding';
const BASE = '/api/tenant/onboarding/entries/:businessId/materials';
const GUARD = 'onboarding.requireMaterialTarget';
const need: Need = { scope: 'guard', guard: GUARD };
const at = (role: Evidence['role'], file: string, fn: string, anchor: string): Evidence => ({
  role,
  unit: `${DIR}/material-work-${file}.ts#${fn}`,
  anchor,
});

type Action = 'Submit' | 'Receive' | 'Remind';
function obligations(button?: Action, disclosure = false): Obligation[] {
  const call = at(
    'call',
    disclosure ? 'access' : 'routes',
    disclosure ? 'materialWorkView' : button ? 'writeMaterial' : 'downloadMaterial',
    'await requireMaterialTarget(tx, deps, ctx, ref',
  );
  const scope = at(
    'scope',
    'access',
    'requireMaterialTarget',
    "loadEmploymentBusiness(tx, ctx.tenantId, ref.businessId, today, scope, 'write')",
  );
  const write = at('impl', 'access', 'requireMaterialWorkAccess', 'await requireObjectWrite(authorize, ctx,');
  const objects = at('impl', 'access', 'requireMaterialWorkAccess', '[EMPLOYMENT_OBJECT, MATERIAL]');
  const permissions: Obligation[] = [{ perm: `guard:${GUARD}`, at: [call, scope] }];
  for (const [object, resource] of [
    ['TenantBase.EmploymentRecord', 'EMPLOYMENT_OBJECT'],
    ['TenantBase.OnboardingMaterial', 'MATERIAL'],
  ]) {
    permissions.push({
      perm: `obj:${object}:view`,
      need,
      facts: ['object:object.* 动作', `objectOp:${object}:view`],
      at: [call, scope, at('impl', 'access', 'requireMaterialView', `action: 'object.view', resource: ${resource}`)],
    });
    if (button)
      permissions.push({
        perm: `obj:${object}:update`,
        need,
        facts: disclosure ? [] : ['object:requireObjectWrite（对象写操作权）'],
        at: [call, scope, write, objects],
      });
  }
  if (button)
    permissions.push({
      perm: `btn:TenantBase.EmploymentRecord#BE16.Material${button}@detail`,
      need,
      facts: ['button:object.button', 'button:buttonResource'],
      at: [
        call,
        scope,
        at(
          'impl',
          'access',
          'requireMaterialWorkAccess',
          "buttonResource(EMPLOYMENT_OBJECT, MATERIAL_BUTTONS[button], 'detail')",
        ),
        at('const', 'access', 'MATERIAL_BUTTONS', `'BE16.Material${button}'`),
      ],
    });
  return permissions;
}

export function materialActionObligations(): Obligation[] {
  const actions = (['Submit', 'Receive', 'Remind'] as const).flatMap((action) => obligations(action, true));
  return [...new Map(actions.map((entry) => [entry.perm, entry])).values()]
    .filter(({ perm }) => !perm.endsWith(':view'))
    .map((entry) => ({ ...entry, need, purpose: 'disclosure:availableActions' }));
}

export const ONBOARDING_MATERIAL_WORK: RequiredTable = {
  [`POST ${BASE}/remind`]: obligations('Remind'),
  [`POST ${BASE}/:id/submit`]: obligations('Submit'),
  [`POST ${BASE}/:id/receive`]: obligations('Receive'),
  [`POST ${BASE}/:id/attachments`]: obligations('Submit'),
  [`POST ${BASE}/:id/attachments/:fileId/upload`]: obligations('Submit'),
  [`GET ${BASE}/:id/submissions/:submissionId/attachments/:fileId/content`]: obligations(),
};
