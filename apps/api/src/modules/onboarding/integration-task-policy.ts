import { defineTable } from '../../route-policy/index.js';
import {
  all,
  BAD_REQUEST,
  guardScope,
  listScope,
  noButton,
  NOT_FOUND,
  object,
  projector,
} from '../../route-policy/presets.js';
import { MY_INTEGRATION } from './integration-task-access.js';

function mine(kind: 'plans' | 'plan' | 'task') {
  const scope =
    kind === 'plans'
      ? listScope('onboarding.listMyIntegration')
      : guardScope(
          kind === 'plan' ? 'onboarding.readMyIntegrationPlan' : 'onboarding.readMyIntegrationTask',
          NOT_FOUND,
        );
  const fields = projector('onboarding.projectMyIntegration', 'onboarding.myIntegration');
  return all(
    [object({ object: MY_INTEGRATION, operation: 'view', scope, button: noButton('融入本人和受托入口只读'), fields })],
    fields,
    kind === 'plans' ? {} : { invalidId: BAD_REQUEST },
  );
}

export const MY_INTEGRATION_POLICIES = defineTable('onboarding', {
  'GET /my/integration/plans': mine('plans'),
  'GET /my/integration/plans/:id': mine('plan'),
  'GET /my/integration/tasks/:id': mine('task'),
});
