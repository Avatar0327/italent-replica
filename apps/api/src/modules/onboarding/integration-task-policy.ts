import { defineTable } from '../../route-policy/index.js';
import {
  all,
  BAD_REQUEST,
  button,
  fixed,
  write,
  guardScope,
  listScope,
  noButton,
  NOT_FOUND,
  object,
  projector,
} from '../../route-policy/presets.js';
import { EMPLOYMENT_OBJECT } from '../employment/context.js';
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

const receipt = fixed(['id', 'revision', 'status'], 'R2-T01 §9.1');
const delegated = guardScope('onboarding.requireFormDelegation', NOT_FOUND);
const complete = object({
  object: MY_INTEGRATION,
  operation: 'update',
  button: button('BE16.IntegrationComplete', 'detail'),
  scope: delegated,
  fields: receipt,
});

export const MY_INTEGRATION_POLICIES = defineTable('onboarding', {
  'GET /my/integration/plans': mine('plans'),
  'GET /my/integration/plans/:id': mine('plan'),
  'GET /my/integration/tasks/:id': mine('task'),
  'POST /my/integration/tasks/:id/complete': all(
    [
      object({
        object: MY_INTEGRATION,
        operation: 'view',
        scope: delegated,
        button: noButton('办理前须可见融入任务'),
        fields: receipt,
      }),
      complete,
      object({
        object: EMPLOYMENT_OBJECT,
        operation: 'create',
        button: noButton('转正原入口按钮由适配器逐项复核'),
        scope: guardScope('employment.linkage', NOT_FOUND),
        fields: receipt,
      }),
    ],
    receipt,
    {
      invalidId: BAD_REQUEST,
      write: write(
        { guard: 'onboarding.requireFormFields' },
        'onboarding.completeIntegrationForm',
        'onboarding.requireIntegrationFormReceipt',
        { ledger: 'single', preconditions: ['assertRevision'] },
      ),
    },
  ),
});
