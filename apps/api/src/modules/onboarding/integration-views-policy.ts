import { defineTable } from '../../route-policy/index.js';
import {
  all,
  button,
  BAD_REQUEST,
  fixed,
  listScope,
  noButton,
  NOT_FOUND,
  object,
  pointScope,
  projector,
} from '../../route-policy/presets.js';
import type { FieldsPolicy, ScopePolicy } from '../../route-policy/types.js';
import { EMPLOYEE_OBJECT, EMPLOYMENT_OBJECT } from '../employment/context.js';
import { integrationActions, type IntegrationCommandAction } from './integration-commands-access.js';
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

const employeeDisplay = object({
  object: EMPLOYEE_OBJECT,
  operation: 'view',
  button: noButton('F-585：只决定范围内融入行的员工姓名与工号披露'),
  scope: listed,
  fields: fixed(['name', 'code'], 'F-585：裁剪员工字段后映射为 employeeName / employeeCode', EMPLOYEE_OBJECT),
});

export const INTEGRATION_VIEW_POLICIES = defineTable('onboarding', {
  'GET /views': all(carriers(counts, listed), counts),
  'GET /views/:view': all(
    carriers(page, listed),
    projector('onboarding.projectViewRow', 'onboarding.integrationViews'),
    {
      invalidId: BAD_REQUEST,
      optional: { ...rowActions(listed, ['start', 'startBatch', ...planActions, 'remind']), employeeDisplay },
    },
  ),
  'GET /plans/:id': all(carriers(detail, point), detail, {
    invalidId: BAD_REQUEST,
    optional: {
      ...rowActions(point, [...planActions, 'remind']),
      employeeDisplay: { ...employeeDisplay, scope: point },
    },
  }),
});
