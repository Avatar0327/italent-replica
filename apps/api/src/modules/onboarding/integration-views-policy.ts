import { defineTable } from '../../route-policy/index.js';
import {
  all,
  button,
  BAD_REQUEST,
  fixed,
  guardScope,
  listScope,
  noButton,
  noScope,
  NOT_FOUND,
  object,
  pointScope,
  projector,
} from '../../route-policy/presets.js';
import type { FieldsPolicy, ScopePolicy } from '../../route-policy/types.js';
import { EMPLOYEE_OBJECT, EMPLOYMENT_OBJECT } from '../employment/context.js';
import { integrationActions, type IntegrationCommandAction } from './integration-commands-access.js';
import { POOL_FIELDS } from './integration-pool-access.js';
import { SCHEME_FIELDS, SCHEME_SETTINGS } from './integration-schemes-access.js';
import { PLAN_OBJECT } from './integration-views-access.js';

const DEC = 'R2-T01 §7.3 / DEC-967';
const counts = fixed(['counts'], DEC);
const page = fixed(['items', 'total'], DEC);
const detail = fixed(
  [
    'id',
    'revision',
    'name',
    'employeeName',
    'employeeCode',
    'status',
    'cycleId',
    'schemeId',
    'startOn',
    'completedAt',
    'attempt',
    'origin',
    'snapshot',
    'tasks',
    'history',
    'availableActions',
  ],
  DEC,
);
const listed = listScope('onboarding.planVisibleSql');
const point = pointScope({ param: 'id' }, 'onboarding.readIntegrationPlan', NOT_FOUND);
const viewButton = noButton('融入查询；行操作另按写入口授权');

/** 视图须同时有任职记录与融入对象的查看权和数据范围（二者取交集）。 */
function carriers(fields: FieldsPolicy, scope: ScopePolicy) {
  return [EMPLOYMENT_OBJECT, PLAN_OBJECT].map((code) =>
    object({ object: code, operation: 'view', button: viewButton, scope, fields }),
  );
}

function rowActions(scope: ScopePolicy, keys: readonly IntegrationCommandAction[]) {
  const fields = fixed(['availableActions'], DEC);
  return Object.fromEntries(
    keys.map((key) => {
      const [code, level, operation] = integrationActions[key];
      return [key, object({ object: PLAN_OBJECT, operation, scope, fields, button: button(`BE16.${code}`, level) })];
    }),
  );
}
const planActions = ['terminate', 'restart', 'syncTaskText'] as const;

function settingDisclosure(keys: readonly string[], scope: ScopePolicy, guard = 'onboarding.planSettings') {
  return object({
    object: SCHEME_SETTINGS,
    operation: 'view',
    button: viewButton,
    scope,
    fields: fixed(keys, DEC, SCHEME_SETTINGS),
    guards: [guard], // other_settings 只控制配置披露。
  });
}

const reminder = settingDisclosure(
  SCHEME_FIELDS,
  listScope('onboarding.reminderVisibleSql'),
  'onboarding.canViewReminder',
);
const employeeDisplay = object({
  object: EMPLOYEE_OBJECT,
  operation: 'view',
  button: noButton('F-585：只决定范围内融入行的员工姓名与工号披露'),
  scope: listed,
  fields: fixed(['name', 'code'], 'F-585：裁剪员工字段后映射为 employeeName / employeeCode', EMPLOYEE_OBJECT),
});

export const INTEGRATION_VIEW_POLICIES = defineTable('onboarding', {
  'GET /views': all(carriers(counts, listed), counts, { optional: { reminder } }),
  'GET /views/:view': all(
    carriers(page, listed),
    projector('onboarding.projectViewRow', 'onboarding.integrationViews'),
    {
      invalidId: BAD_REQUEST,
      optional: { ...rowActions(listed, ['start', 'startBatch', ...planActions, 'remind']), employeeDisplay, reminder },
    },
  ),
  'GET /plans/:id': all(carriers(detail, point), detail, {
    invalidId: BAD_REQUEST,
    optional: {
      ...rowActions(point, [...planActions, 'remind']),
      scheme: settingDisclosure(SCHEME_FIELDS, guardScope('onboarding.requireSchemeOrgs', NOT_FOUND)),
      pool: settingDisclosure(POOL_FIELDS, noScope('任务池分类是租户级配置')),
      employeeDisplay: { ...employeeDisplay, scope: point },
    },
  }),
});
