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

type Spec = Parameters<typeof object>[0];
const update = (obj: Spec['object'], scope: Spec['scope'], fields: Spec['fields'], btn: Spec['button']) =>
  object({ object: obj, operation: 'update', scope, fields, button: btn });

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
      update(EMPLOYMENT_OBJECT, entryScope, fields, button(mapped.code, mapped.level)),
      update(PREPARATION, entryScope, fields, noButton('准备事项业务按钮由任职对象判定')),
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
type Btn = (typeof PREPARATION_BUTTONS)[keyof typeof PREPARATION_BUTTONS];
// 清单的动作披露与写入口同判定：除按钮所在的任职对象外，还要有准备事项对象的写范围
const actions = (scope: typeof entryScope, buttons: readonly Btn[], withPrep = false) =>
  all(
    [
      ...buttons.map((b) => update(b.object, scope, actionFields, button(b.code, b.level))),
      ...(withPrep ? [update(PREPARATION, scope, actionFields, noButton('准备事项业务按钮由任职对象判定'))] : []),
    ],
    actionFields,
  );
const { start, remind, complete, batch } = PREPARATION_BUTTONS;
const entryActions = actions(entryScope, [start, remind], true);
const mineActions = actions(mineScope, [complete, batch]);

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

const mineReceipt = (paths: string[]) => fixed(paths, 'R2-T01 §9.1 办理回执仅回最小状态');
type MineFields = ReturnType<typeof mineReceipt>;

/** 办理两个写入口共用：查看待办 + 更新待办；工号回写经任职编辑且关闭向后联动，联动范围复核（DEC-178）静态可达 */
function mineWriteObjects(action: 'complete' | 'batch', fields: MineFields, rows?: Spec['rows']) {
  const mapped = PREPARATION_BUTTONS[action];
  return [
    object({ object: PREPARATION, operation: 'view', scope: mineScope, button: noButton('办理须可见待办'), fields }),
    object({
      object: PREPARATION,
      operation: 'update',
      scope: mineScope,
      button: button(mapped.code, mapped.level),
      fields,
      guards: ['employment.linkage'],
      ...(rows ? { rows } : {}),
    }),
  ];
}

const mineWriteRule = (ledger: 'single' | 'perItem') =>
  write(
    { guard: 'onboarding.requirePreparationHandler' },
    'onboarding.requirePreparationAssignee',
    'onboarding.requirePreparationAssignee',
    { ledger, controls: ['values'], preconditions: ['onboarding.lockPreparationEntry'] },
  );

/** 单条办理：回执只回 id / revision / status；路径 ID 非法返回 400。 */
function mineCompleteWrite() {
  const fields = mineReceipt(['id', 'revision', 'status']);
  return all(mineWriteObjects('complete', fields), fields, {
    invalidId: BAD_REQUEST,
    write: mineWriteRule('single'),
  });
}

/** 批量办理：逐行回执 items.*；待办标识是控制项，逐条落台账；路径无 ID 参数。 */
function mineBatchWrite() {
  const fields = mineReceipt(['items.id', 'items.revision', 'items.status', 'items.code']);
  const rows: Spec['rows'] = {
    path: 'targets[*]',
    target: { body: 'targets[*].id' },
    fields: none('待办标识是控制项'),
    batch: 'receipt',
  };
  return all(mineWriteObjects('batch', fields, rows), fields, { write: mineWriteRule('perItem') });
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
  'POST /my/preparations/:id/complete': mineCompleteWrite(),
  'POST /my/preparations/complete-batch': mineBatchWrite(),
});
