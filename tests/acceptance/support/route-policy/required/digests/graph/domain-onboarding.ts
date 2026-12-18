/**
 * 直接依赖图：区域 domain-onboarding（节点 → 直接依赖，字典序；同文件的依赖写作 #名字；没有依赖的叶子不登记）。
 * 生成文件（F-072）：改源码后用 `ROUTE_POLICY_UPDATE_DIGESTS=1` 重算，不要手改；冲突时取任一侧后重算。
 */
import type { Graph } from '../../../evidence-graph.js';

export const GRAPH: Graph = {
  'packages/domain/src/onboarding/permission.ts#ONBOARDING_BUTTONS': ['#action', '#rowAndDetail'],
  'packages/domain/src/onboarding/permission.ts#ONBOARDING_MENTOR_RELATION_BUTTON': ['#action'],
  'packages/domain/src/onboarding/permission.ts#rowAndDetail': ['#action'],
  'packages/domain/src/onboarding/preparation-notice-templates.ts#renderPreparationNotice': [
    '#PREPARATION_NOTICE_TEMPLATES',
  ],
};
