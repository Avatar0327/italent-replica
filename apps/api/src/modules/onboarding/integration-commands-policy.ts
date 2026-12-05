import type { FieldsPolicy } from '../../route-policy/types.js';
import { defineTable } from '../../route-policy/index.js';
import {
  all,
  BAD_REQUEST,
  button,
  fixed,
  guardScope,
  noButton,
  noScope,
  NOT_FOUND,
  object,
  write,
} from '../../route-policy/presets.js';
import { EMPLOYMENT_OBJECT } from '../employment/context.js';
import { integrationActions, type IntegrationCommandAction } from './integration-commands-access.js';
import { PLAN_OBJECT } from './integration-views-access.js';

/** F-617c：融入办理类任务沿转正原入口授权，新增权与员工范围 / 任职联动由适配器在事务内复核（DEC-1096）。 */
const processCreate = (fields: FieldsPolicy, linked: boolean) =>
  object({
    object: EMPLOYMENT_OBJECT,
    operation: 'create',
    button: noButton('转正原入口按钮由适配器逐项复核'),
    scope: linked
      ? guardScope('employment.linkage', NOT_FOUND)
      : noScope('批量启动只做对象新增权复核，联动复核在单条回执'),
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
      processCreate(fields, action !== 'startBatch'),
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
