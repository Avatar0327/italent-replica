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
/**
 * F-617c：流程动作首发实际会走转正原入口的创建与提交检查（DEC-1096）：对象新增 + Employment.Create + 员工范围，
 * 再是 Employment.Submit + 业务写范围（沿员工数据范围，范围外按不存在）。表单类任务不进入这些检查，由适配器在事务内逐项复核。
 */
const launchRights = [
  object({
    object: EMPLOYMENT_OBJECT,
    operation: 'create',
    button: button('Employment.Create', 'detail'),
    scope: guardScope('employment.scope', NOT_FOUND),
    fields: receipt,
  }),
  object({
    object: EMPLOYMENT_OBJECT,
    operation: 'update',
    button: button('Employment.Submit', 'detail'),
    scope: guardScope('employment.scope', NOT_FOUND),
    fields: receipt,
  }),
];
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
      ...launchRights,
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
