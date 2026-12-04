/**
 * 直接依赖图：区域 domain-personnel（节点 → 直接依赖，字典序；同文件的依赖写作 #名字；没有依赖的叶子不登记）。
 * 生成文件（F-072）：改源码后用 `ROUTE_POLICY_UPDATE_DIGESTS=1` 重算，不要手改；冲突时取任一侧后重算。
 */
import type { Graph } from '../../../evidence-graph.js';

export const GRAPH: Graph = {
  'packages/domain/src/personnel/catalog.ts#PERSONNEL_OBJECTS': [
    '#EMPLOYEE_ATTRIBUTE_FIELDS',
    '#PERSONNEL_BUTTONS',
    '#PERSONNEL_OBJECT',
    '#PERSONNEL_REQUEST_OBJECT',
    '#SUBSET_EMPLOYEE_ATTRIBUTES',
    '#TENURE_FIELDS',
    '#metadata',
    'packages/domain/src/personnel/fields.ts#EMPLOYEE_FIELDS',
    'packages/domain/src/personnel/fields.ts#SUBSETS',
  ],
  'packages/domain/src/personnel/catalog.ts#PERSONNEL_SCOPE_FIELDS': ['#PERSONNEL_OBJECT', '#PERSONNEL_OBJECTS'],
  'packages/domain/src/personnel/fields.ts#EMPLOYEE_EDITABLE_FIELDS': ['#NATIVE_REGION_FIELD'],
  'packages/domain/src/personnel/fields.ts#EMPLOYEE_FIELDS': [
    '#EMPLOYEE_EDITABLE_FIELDS',
    '#EMPLOYEE_REFLECTED_FIELDS',
  ],
  'packages/domain/src/personnel/fields.ts#subsetAttachmentFields': ['#SUBSETS', '#SUBSET_ATTACHMENT_FIELD_CODES'],
  'packages/domain/src/personnel/tenure.ts#computeTenure': ['#day', '#decimalYears'],
};
