/**
 * 直接依赖图：区域 domain-hr-analysis（节点 → 直接依赖，字典序；同文件的依赖写作 #名字；没有依赖的叶子不登记）。
 * 生成文件（F-072）：改源码后用 `ROUTE_POLICY_UPDATE_DIGESTS=1` 重算，不要手改；冲突时取任一侧后重算。
 */
import type { Graph } from '../../../evidence-graph.js';

export const GRAPH: Graph = {
  'packages/domain/src/hr-analysis/all-people.ts#ALL_PEOPLE_COLUMNS': ['#person', '#record'],
  'packages/domain/src/hr-analysis/reports.ts#CELL_LABELS': [
    'packages/domain/src/hr-analysis/roster.ts#EMPLOY_TYPE_LABELS',
  ],
  'packages/domain/src/hr-analysis/reports.ts#CONTRACT_LEDGER_COLUMNS': ['#FIXED', '#col'],
  'packages/domain/src/hr-analysis/reports.ts#EMPLOYMENT_HISTORY_COLUMNS': ['#FIXED', '#col'],
  'packages/domain/src/hr-analysis/reports.ts#FIXED': ['#col'],
  'packages/domain/src/hr-analysis/reports.ts#MOVEMENT_DETAIL_COLUMNS': ['#FIXED', '#col'],
  'packages/domain/src/hr-analysis/reports.ts#PERSONNEL_REPORTS': ['#analysis'],
  'packages/domain/src/hr-analysis/reports.ts#ROSTER_BASES': [
    'packages/domain/src/hr-analysis/roster.ts#ROSTER_EMPLOYEE_STATUSES',
    'packages/domain/src/hr-analysis/roster.ts#ROSTER_EMPLOY_TYPES',
  ],
  'packages/domain/src/hr-analysis/reports.ts#analysis': ['#BASE'],
  'packages/domain/src/hr-analysis/reports.ts#reportCellLabel': ['#CELL_LABELS'],
  'packages/domain/src/hr-analysis/roster.ts#ROSTER_COLUMNS': ['#contract', '#person', '#record'],
  'packages/domain/src/hr-analysis/roster.ts#ROSTER_FIXED_COLUMNS': ['#person'],
  'packages/domain/src/hr-analysis/roster.ts#rosterCellText': [
    'packages/domain/src/employment/employee-status.ts#EMPLOYEE_STATUS_LABELS',
    '#EMPLOY_TYPE_LABELS',
    '#TERM_TYPE_LABELS',
  ],
  'packages/domain/src/hr-analysis/roster.ts#tenureYears': ['#day'],
  'packages/domain/src/hr-analysis/segments.ts#ageSample': ['packages/domain/src/personnel/tenure.ts#ageOn'],
  'packages/domain/src/hr-analysis/segments.ts#ageSegment': [
    '#AGE_SEGMENTS',
    '#SEGMENT_NONE',
    'packages/domain/src/personnel/tenure.ts#ageOn',
  ],
  'packages/domain/src/hr-analysis/segments.ts#educationTier': ['#EDUCATION_TIERS', '#SEGMENT_NONE', '#blank'],
  'packages/domain/src/hr-analysis/segments.ts#genderSegment': ['#GENDER_ALIASES', '#SEGMENT_NONE', '#blank'],
  'packages/domain/src/hr-analysis/segments.ts#tenureSample': ['packages/domain/src/hr-analysis/roster.ts#tenureYears'],
  'packages/domain/src/hr-analysis/segments.ts#tenureSegment': ['#SEGMENT_NONE', '#TENURE_SEGMENTS', '#tenureSample'],
};
