/**
 * 人事流程看板路由（BE-13c、F-547）的 F-039 声明：权限都是对象 TenantBase.HrProcessDashboard 的查看权
 * （hr-process-dashboard-routes.ts processContext → objectContext），范围按同一对象的数据范围解析（requestScope），
 * 与审批披露（参与人 / 审批管理员范围）取交集后在 SQL 内先于分页叠加。响应只含固定键的数字、ID 与在途明细 14 列。
 */
import { APPROVAL_INSTANCE_OBJECT, HR_PROCESS_DASHBOARD_OBJECT } from '@italent/domain';
import { defineTable } from '../../route-policy/index.js';
import { button, fixed, listScope, noButton, noFields, object } from '../../route-policy/presets.js';
import { HR_PROCESS_DASHBOARD_BASE } from './hr-process-dashboard-routes.js';
import { detailRows, NAME_DISCLOSURE_OPTIONAL } from './name-disclosure-policy.js';

const read = (fields: ReturnType<typeof fixed>, names?: typeof NAME_DISCLOSURE_OPTIONAL) =>
  object({
    object: HR_PROCESS_DASHBOARD_OBJECT,
    operation: 'view',
    button: noButton('看板只读，按对象查看权'),
    scope: listScope('hrProcessDashboard.visibility'),
    fields,
    // 审批披露的管理员分支（approvalVisible → adminScope）：按钮 + 业务范围只放宽可见的审批实例，不参与准入
    optional: {
      ...Object.fromEntries(
        (['adminTransfer', 'adminIntervene'] as const).map((code) => [
          code,
          object({
            object: APPROVAL_INSTANCE_OBJECT,
            operation: 'button',
            button: button(code, 'detail'),
            scope: listScope('approval.adminScope'),
            fields: noFields('只向看板 SQL 提供审批实例的范围谓词'),
          }),
        ]),
      ),
      ...names,
    },
  });

const WINDOW = ['asOf', 'from', 'to', 'hasDataPermission'];

export const HR_PROCESS_DASHBOARD_POLICIES = defineTable('hr-process-dashboard', {
  [`GET ${HR_PROCESS_DASHBOARD_BASE}`]: read(
    fixed([...WINDOW, 'components'], 'hr-process-dashboard-routes.ts 概览：固定键，组件值是范围内的计数'),
  ),
  [`GET ${HR_PROCESS_DASHBOARD_BASE}/components/:code`]: read(detailRows('hrProcessDetail'), NAME_DISCLOSURE_OPTIONAL),
  [`GET ${HR_PROCESS_DASHBOARD_BASE}/components/:code/export`]: read(
    fixed(['file'], 'processExportColumns：通用六列、7.2.05 在途列表二十列，值沿用 D 的审批披露投影'),
  ),
});
