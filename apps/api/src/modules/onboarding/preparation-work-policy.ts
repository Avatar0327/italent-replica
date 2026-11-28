import { defineTable } from '../../route-policy/index.js';
import {
  all,
  BAD_REQUEST,
  button,
  fixed,
  guardScope,
  noButton,
  noFields,
  none,
  NOT_FOUND,
  object,
  projector,
  write,
} from '../../route-policy/presets.js';
import { EMPLOYMENT_OBJECT } from '../employment/context.js';
import { PREPARATION, PREPARATION_BUTTONS } from './preparation-work-access.js';

const entryScope = guardScope('onboarding.requirePreparationTarget', NOT_FOUND);
const mineScope = guardScope('onboarding.requirePreparationAssignee', NOT_FOUND);

function entryCarriers(fields: ReturnType<typeof projector> | ReturnType<typeof fixed>) {
  return [EMPLOYMENT_OBJECT, PREPARATION].map((code) =>
    object({
      object: code,
      operation: 'view',
      scope: entryScope,
      button: noButton('准备清单须有双对象查看及范围'),
      fields,
    }),
  );
}

function entryWrite(action: 'start' | 'remind') {
  const mapped = PREPARATION_BUTTONS[action];
  const fields = fixed(
    ['items.itemId', 'items.taskId', 'items.revision', 'items.status', 'items.code'],
    'R2-T01 §9.1 准备发起 / 催办仅回最小状态',
  );
  return all(
    [
      ...entryCarriers(fields),
      object({
        object: EMPLOYMENT_OBJECT,
        operation: 'update',
        scope: entryScope,
        button: button(mapped.code, mapped.level),
        fields,
      }),
      object({
        object: PREPARATION,
        operation: 'update',
        scope: entryScope,
        button: noButton('准备事项业务按钮由任职对象判定'),
        fields,
      }),
    ],
    fields,
    {
      invalidId: BAD_REQUEST,
      write: write(
        { guard: 'onboarding.requirePreparationEntryWrite' },
        'onboarding.requirePreparationTarget',
        'onboarding.requirePreparationTarget',
        {
          ledger: 'single',
          controls: ['itemIds'],
          preconditions: ['onboarding.lockPreparationEntry'],
        },
      ),
    },
  );
}

const actionFields = noFields('仅决定准备事项可用动作');
const entryActions = all(
  [
    object({
      object: EMPLOYMENT_OBJECT,
      operation: 'update',
      scope: entryScope,
      fields: actionFields,
      button: button(PREPARATION_BUTTONS.start.code, PREPARATION_BUTTONS.start.level),
    }),
    object({
      object: EMPLOYMENT_OBJECT,
      operation: 'button',
      scope: entryScope,
      fields: actionFields,
      button: button(PREPARATION_BUTTONS.remind.code, PREPARATION_BUTTONS.remind.level),
    }),
  ],
  actionFields,
);
const mineActions = all(
  [
    object({
      object: PREPARATION,
      operation: 'update',
      scope: mineScope,
      fields: actionFields,
      button: button(PREPARATION_BUTTONS.complete.code, PREPARATION_BUTTONS.complete.level),
    }),
    object({
      object: PREPARATION,
      operation: 'button',
      scope: mineScope,
      fields: actionFields,
      button: button(PREPARATION_BUTTONS.batch.code, PREPARATION_BUTTONS.batch.level),
    }),
  ],
  actionFields,
);

const mineFields = projector('onboarding.projectMyPreparation', 'onboarding.myPreparation');
const mineView = () =>
  object({
    object: PREPARATION,
    operation: 'view',
    scope: mineScope,
    button: noButton('办理人本人待办'),
    fields: mineFields,
  });
const mineRead = all([mineView()], mineFields, { optional: { availableActions: mineActions } });

function mineWrite(action: 'complete' | 'batch') {
  const mapped = PREPARATION_BUTTONS[action];
  const fields = fixed(
    action === 'batch' ? ['items.id', 'items.revision', 'items.status', 'items.code'] : ['id', 'revision', 'status'],
    'R2-T01 §9.1 办理回执仅回最小状态',
  );
  return all(
    [
      object({ object: PREPARATION, operation: 'view', scope: mineScope, button: noButton('办理须可见待办'), fields }),
      object({
        object: PREPARATION,
        operation: 'update',
        scope: mineScope,
        button: button(mapped.code, mapped.level),
        fields,
        // 工号回写经任职编辑且关闭向后联动；联动范围复核（DEC-178）静态可达，开启联动时仍按范围拒绝
        guards: ['employment.linkage'],
        ...(action === 'batch'
          ? {
              rows: {
                path: 'targets[*]',
                target: { body: 'targets[*].id' },
                fields: none('待办标识是控制项'),
                batch: 'receipt' as const,
              },
            }
          : {}),
      }),
    ],
    fields,
    {
      ...(action === 'batch' ? {} : { invalidId: BAD_REQUEST }),
      write: write(
        { guard: 'onboarding.requirePreparationHandler' },
        'onboarding.requirePreparationAssignee',
        'onboarding.requirePreparationAssignee',
        {
          ledger: action === 'batch' ? 'perItem' : 'single',
          controls: action === 'batch' ? ['values'] : ['values'],
          preconditions: ['onboarding.lockPreparationEntry'],
        },
      ),
    },
  );
}

const listFields = projector('onboarding.projectEntryPreparations', 'onboarding.entryPreparations');
export const PREPARATION_WORK_POLICIES = defineTable('onboarding', {
  'GET /entries/:businessId/preparations': all(entryCarriers(listFields), listFields, {
    invalidId: BAD_REQUEST,
    optional: { availableActions: entryActions },
  }),
  'POST /entries/:businessId/preparations/start': entryWrite('start'),
  'POST /entries/:businessId/preparations/remind': entryWrite('remind'),
  'GET /my/preparations': mineRead,
  'GET /my/preparations/:id': all([mineView()], mineFields, {
    invalidId: BAD_REQUEST,
    optional: { availableActions: mineActions },
  }),
  'POST /my/preparations/:id/complete': mineWrite('complete'),
  'POST /my/preparations/complete-batch': mineWrite('batch'),
});
