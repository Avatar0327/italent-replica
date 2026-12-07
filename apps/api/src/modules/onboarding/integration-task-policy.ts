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
/**
 * F-617c：只有流程动作任务的首发才进入转正原入口的创建与提交检查（DEC-1096），表单、测评任务不进入，
 * 所以登记为具名条件守卫 onboarding.integrationProcessLaunch（必需项表按 when: 关联任职记录的新增 / 更新与两个按钮）。
 */
const complete = object({
  object: MY_INTEGRATION,
  operation: 'update',
  button: button('BE16.IntegrationComplete', 'detail'),
  scope: delegated,
  fields: receipt,
  guards: ['onboarding.integrationProcessLaunch'],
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
