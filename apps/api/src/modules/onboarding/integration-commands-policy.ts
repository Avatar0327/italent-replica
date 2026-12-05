import type { FieldsPolicy } from '../../route-policy/types.js';
import { defineTable } from '../../route-policy/index.js';
import {
  all,
  BAD_REQUEST,
  button,
  fixed,
  guardScope,
  noButton,
  NOT_FOUND,
  object,
  write,
} from '../../route-policy/presets.js';
import { EMPLOYMENT_OBJECT } from '../employment/context.js';
import { integrationActions, type IntegrationCommandAction } from './integration-commands-access.js';
import { PLAN_OBJECT } from './integration-views-access.js';

/**
 * F-617c：只有“终止”会真正进入转正业务——按原撤回入口的资格（Employment.Withdraw、业务写范围、原发起人）收口在途转正申请
 * （DEC-1096）。其余命令只处理融入对象，适配器只读定位 / 判断可恢复，不做任何转正授权，所以不声明。
 */
const processWithdraw = (fields: FieldsPolicy) =>
  object({
    object: EMPLOYMENT_OBJECT,
    operation: 'update',
    button: button('Employment.Withdraw', 'detail'),
    scope: guardScope('employment.scope', NOT_FOUND),
    fields,
  });

function command(action: IntegrationCommandAction) {
  const fields = fixed(
    action === 'startBatch'
      ? ['items']
      : action === 'start' || action === 'restart'
        ? ['id', 'revision', 'status', 'code']
        : ['id', 'revision', 'status'],
    'R2-T01 §9.1',
  );
  const [code, level, operation] = integrationActions[action];
  const scope = guardScope('onboarding.integrationCommandTarget', NOT_FOUND);
  return all(
    [
      ...[EMPLOYMENT_OBJECT, PLAN_OBJECT].map((code) =>
        object({ object: code, operation: 'view', button: noButton('任职记录与融入范围取交集'), fields, scope }),
      ),
      object({ object: PLAN_OBJECT, operation, button: button(`BE16.${code}`, level), fields, scope }),
      ...(action === 'terminate' ? [processWithdraw(fields)] : []),
    ],
    fields,
    {
      invalidId: BAD_REQUEST,
      write: write(
        { guard: 'onboarding.requireIntegrationAction' },
        'onboarding.integrationCommand',
        'onboarding.visibleIntegrationTarget',
        {
          ledger: action === 'startBatch' ? 'perItem' : 'single',
          preconditions: ['assertRevision', ...(action === 'terminate' ? ['openRun'] : [])],
        },
      ),
    },
  );
}

export const INTEGRATION_COMMAND_POLICIES = defineTable('onboarding', {
  'POST /plans': command('start'),
  'POST /plans/start-batch': command('startBatch'),
  'POST /plans/:id/terminate': command('terminate'),
  'POST /plans/:id/restart': command('restart'),
  'POST /plans/:id/sync-task-text': command('syncTaskText'),
  'POST /tasks/:id/remind': command('remind'),
});
