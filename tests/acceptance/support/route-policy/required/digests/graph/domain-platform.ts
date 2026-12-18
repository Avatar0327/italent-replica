/**
 * 直接依赖图：区域 domain-platform（节点 → 直接依赖，字典序；同文件的依赖写作 #名字；没有依赖的叶子不登记）。
 * 生成文件（F-072）：改源码后用 `ROUTE_POLICY_UPDATE_DIGESTS=1` 重算，不要手改；冲突时取任一侧后重算。
 */
import type { Graph } from '../../../evidence-graph.js';

export const GRAPH: Graph = {
  'packages/domain/src/platform/employee-self-service.ts#EMPLOYEE_DEFAULT_VIEW_FIELDS': [
    '#EMPLOYEE_DEFAULT_EDIT_FIELDS',
    '#EMPLOYEE_READONLY_FIELDS',
  ],
  'packages/domain/src/platform/employee-self-service.ts#EMPLOYEE_SELF_SERVICE_BUTTONS': [
    '#EMPLOYEE_TRANSFER_BUTTONS',
    '#SELF_APPLICATION_BUTTONS',
  ],
  'packages/domain/src/platform/employee-self-service.ts#SELF_APPLICATION_OBJECTS': ['#applicationObject'],
  'packages/domain/src/platform/employee-self-service.ts#applicationObject': [
    '#EMPLOYEE_READONLY_FIELDS',
    '#SELF_APPLICATION_FIELDS',
  ],
  'packages/domain/src/platform/sha256.ts#sha256Hex': ['#K', '#rotr', '#utf8'],
  'packages/domain/src/platform/standard-grants.ts#objectCatalogDigest': [
    'packages/domain/src/platform/sha256.ts#sha256Hex',
  ],
  'packages/domain/src/platform/standard-grants.ts#objectGrantItems': [
    '#buttonGrantCode',
    '#fieldGrantCode',
    '#objectGrantCode',
    '#opGrantCode',
  ],
  'packages/domain/src/platform/standard-presets.ts#ANALYTICS_BE13A_OBJECTS': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#ANALYTICS_BE13A_SEE_ALL': [
    'packages/domain/src/permission/module-actions.ts#ORG_EMPLOYEE_APP',
    '#ANALYTICS_BE13A_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#ANALYTICS_BE13B_OBJECTS': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#ANALYTICS_BE13B_SEE_ALL': [
    'packages/domain/src/permission/module-actions.ts#ORG_EMPLOYEE_APP',
    '#ANALYTICS_BE13B_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#ASSESSMENT_SEE_ALL': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    'packages/domain/src/permission/module-actions.ts#ORG_EMPLOYEE_APP',
  ],
  'packages/domain/src/platform/standard-presets.ts#BE16_SEE_ALL': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    'packages/domain/src/permission/module-actions.ts#ORG_EMPLOYEE_APP',
  ],
  'packages/domain/src/platform/standard-presets.ts#BLACKLIST_SEE_ALL': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    'packages/domain/src/permission/module-actions.ts#ORG_EMPLOYEE_APP',
  ],
  'packages/domain/src/platform/standard-presets.ts#BUSINESS_OBJECTS': [
    'packages/domain/src/approval/catalog.ts#APPROVAL_OBJECTS',
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    'packages/domain/src/personnel/catalog.ts#PERSONNEL_OBJECTS',
    '#CONFIG_OBJECTS',
    '#JOB_GRAPH_PRESET_OBJECTS',
    '#SOCIAL_INSURANCE_PRESET_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#CONFIG_OBJECTS': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#DUTY_TRANSFER_SEE_ALL': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    'packages/domain/src/permission/module-actions.ts#ORG_EMPLOYEE_APP',
  ],
  'packages/domain/src/platform/standard-presets.ts#EMPLOYEE_PROFILE': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    'packages/domain/src/permission/module-actions.ts#ORG_EMPLOYEE_APP',
    'packages/domain/src/platform/employee-self-service.ts#EMPLOYEE_DEFAULT_CREATE',
    'packages/domain/src/platform/employee-self-service.ts#EMPLOYEE_DEFAULT_EDIT_FIELDS',
    'packages/domain/src/platform/employee-self-service.ts#EMPLOYEE_DEFAULT_VIEW_FIELDS',
    'packages/domain/src/platform/employee-self-service.ts#EMPLOYEE_PAGES',
    'packages/domain/src/platform/employee-self-service.ts#EMPLOYEE_SELF_SERVICE_BUTTONS',
    'packages/domain/src/platform/employee-self-service.ts#EMPLOYEE_SELF_SERVICE_CODE',
    'packages/domain/src/platform/employee-self-service.ts#SELF_APPLICATION_OBJECTS',
    '#fieldSubset',
    'packages/domain/src/qualification/catalog.ts#QUALIFICATION_APP',
    'packages/domain/src/qualification/catalog.ts#QUALIFICATION_PAGES',
  ],
  'packages/domain/src/platform/standard-presets.ts#ESTABLISHMENT_SCHEME_DATASOURCE': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#HR_BOARD_OBJECT_CODES': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#HR_BOARD_SEE_ALL': [
    'packages/domain/src/permission/module-actions.ts#ORG_EMPLOYEE_APP',
    '#HR_BOARD_OBJECT_CODES',
  ],
  'packages/domain/src/platform/standard-presets.ts#HR_DASHBOARD_SEE_ALL': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    'packages/domain/src/permission/module-actions.ts#ORG_EMPLOYEE_APP',
  ],
  'packages/domain/src/platform/standard-presets.ts#HR_PROCESS_DASHBOARD_SEE_ALL': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    'packages/domain/src/permission/module-actions.ts#ORG_EMPLOYEE_APP',
  ],
  'packages/domain/src/platform/standard-presets.ts#HR_REPORT_DESIGN_SEE_ALL': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    'packages/domain/src/permission/module-actions.ts#ORG_EMPLOYEE_APP',
  ],
  'packages/domain/src/platform/standard-presets.ts#IDP_PROFILES': [
    'packages/domain/src/idp/catalog.ts#IDP_APP',
    'packages/domain/src/idp/catalog.ts#IDP_OBJECTS',
    '#IDP_KEY_INFO',
    '#IDP_PLAN_CONTENT',
    '#full',
    '#readOnly',
  ],
  'packages/domain/src/platform/standard-presets.ts#JOB_GRAPH_PRESET_OBJECTS': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#MANAGER_OBJECTS': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    'packages/domain/src/personnel/catalog.ts#PERSONNEL_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#ORG_ADJUSTMENT_SEE_ALL': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    'packages/domain/src/permission/module-actions.ts#ORG_EMPLOYEE_APP',
  ],
  'packages/domain/src/platform/standard-presets.ts#QUALIFICATION_PROFILES': [
    'packages/domain/src/evaluation/catalog.ts#EVALUATION_APP',
    'packages/domain/src/evaluation/catalog.ts#EVALUATION_OBJECTS',
    'packages/domain/src/evaluation/flow-catalog.ts#EVALUATION_FLOW_OBJECTS',
    '#full',
    '#readOnly',
    'packages/domain/src/qualification/catalog.ts#QUALIFICATION_APP',
    'packages/domain/src/qualification/catalog.ts#QUALIFICATION_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#READ_ONLY_OBJECTS': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    '#ANALYTICS_BE13A_OBJECTS',
    '#ANALYTICS_BE13B_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#SOCIAL_INSURANCE_PRESET_OBJECTS': [
    '#SOCIAL_INSURANCE_VIEW_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#SOCIAL_INSURANCE_VIEW_OBJECTS': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#STANDARD_PROFILES': [
    'packages/domain/src/approval/catalog.ts#APPROVAL_PROCESS_OBJECT',
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    'packages/domain/src/permission/module-actions.ts#ORG_EMPLOYEE_APP',
    '#ANALYTICS_BE13A_SEE_ALL',
    '#ANALYTICS_BE13B_SEE_ALL',
    '#ASSESSMENT_SEE_ALL',
    '#BE16_SEE_ALL',
    '#BLACKLIST_SEE_ALL',
    '#BUSINESS_OBJECTS',
    '#CORE_HR',
    '#DUTY_TRANSFER_SEE_ALL',
    '#EMPLOYEE_PROFILE',
    '#HR_BOARD_OBJECT_CODES',
    '#HR_BOARD_SEE_ALL',
    '#HR_DASHBOARD_SEE_ALL',
    '#HR_PROCESS_DASHBOARD_SEE_ALL',
    '#HR_REPORT_DESIGN_SEE_ALL',
    '#IDP_PROFILES',
    '#MANAGER_OBJECTS',
    '#ORG_ADJUSTMENT_SEE_ALL',
    '#QUALIFICATION_PROFILES',
    '#SOCIAL_INSURANCE_VIEW_OBJECTS',
    '#SUCCESSION_PROFILES',
    '#fieldSubset',
    '#full',
    '#grant',
    '#readOnly',
    '#withoutDailyWage',
    '#withoutInsuranceAdjust',
    '#withoutOnboardingStatuses',
    '#withoutProvinceFields',
    'packages/domain/src/survey360/catalog.ts#SURVEY360_APP',
    'packages/domain/src/survey360/catalog.ts#SURVEY360_PROFILES',
    'packages/domain/src/talent-review/catalog.ts#TALENT_REVIEW_APP',
    'packages/domain/src/talent-review/catalog.ts#TALENT_REVIEW_OBJECTS',
    'packages/domain/src/talent-review/catalog.ts#TALENT_REVIEW_SEE_ALL_OBJECTS',
    'packages/domain/src/talent/catalog.ts#TALENT_APP',
    'packages/domain/src/talent/catalog.ts#TALENT_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#SUCCESSION_PROFILES': [
    '#ALL_WRITES',
    '#full',
    '#partial',
    '#succession',
    'packages/domain/src/succession/catalog.ts#SUCCESSION_APP',
    'packages/domain/src/succession/catalog.ts#SUCCESSION_CONFIG_OBJECTS',
    'packages/domain/src/succession/catalog.ts#SUCCESSION_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#full': [
    'packages/domain/src/platform/employee-self-service.ts#SELF_APPLICATION_BUTTONS',
  ],
  'packages/domain/src/platform/standard-presets.ts#grant': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    '#BE16_SEE_ALL',
    '#READ_ONLY_OBJECTS',
    '#full',
    '#partial',
    '#readOnly',
  ],
  'packages/domain/src/platform/standard-presets.ts#partial': ['#full'],
  'packages/domain/src/platform/standard-presets.ts#succession': [
    'packages/domain/src/succession/catalog.ts#SUCCESSION_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#withoutDailyWage': [
    'packages/domain/src/personnel/catalog.ts#PERSONNEL_OBJECT',
  ],
  'packages/domain/src/platform/standard-presets.ts#withoutInsuranceAdjust': [
    'packages/domain/src/permission/module-actions.ts#INSURANCE_ADJUST_FIELDS',
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#withoutOnboardingStatuses': [
    'packages/domain/src/onboarding/permission.ts#ONBOARDING_ENTRY_STATUS_FIELDS',
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
  ],
  'packages/domain/src/platform/standard-presets.ts#withoutProvinceFields': [
    'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
    'packages/domain/src/personnel/catalog.ts#PERSONNEL_OBJECT',
    'packages/domain/src/personnel/fields.ts#NATIVE_REGION_FIELD',
    'packages/domain/src/personnel/fields.ts#PLACE_REGION_FIELD',
  ],
};
