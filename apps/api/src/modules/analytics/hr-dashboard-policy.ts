/**
 * 人事看板路由（BE-12b、F-547）的 F-039 声明：概览、明细与下载都按对象 TenantBase.HrDashboard 的查看权
 * （hr-dashboard-routes.ts dashboardContext → objectContext），范围按同一对象的数据范围解析（requestScope，页面编码
 * TenantBase.HrDashboard.list），在 SQL 内先于分页叠加（hr-dashboard.ts visible）。响应只含固定键的数字与 ID，不含业务字段。
 */
import { HR_DASHBOARD_OBJECT } from '@italent/domain';
import { defineTable } from '../../route-policy/index.js';
import { fixed, listScope, noButton, object } from '../../route-policy/presets.js';
import { HR_DASHBOARD_BASE } from './hr-dashboard-routes.js';
import { detailRows, NAME_DISCLOSURE_OPTIONAL } from './name-disclosure-policy.js';

const read = (fields: ReturnType<typeof fixed>, optional?: typeof NAME_DISCLOSURE_OPTIONAL) =>
  object({
    object: HR_DASHBOARD_OBJECT,
    operation: 'view',
    button: noButton('看板只读，按对象查看权'),
    scope: listScope('hrDashboard.visibility'),
    fields,
    ...(optional ? { optional } : {}),
  });

export const HR_DASHBOARD_POLICIES = defineTable('hr-dashboard', {
  [`GET ${HR_DASHBOARD_BASE}`]: read(
    fixed(['asOf', 'hasDataPermission', 'indicators'], 'hr-dashboard-routes.ts 概览：固定键，指标值是范围内的计数'),
  ),
  [`GET ${HR_DASHBOARD_BASE}/indicators/:code`]: read(detailRows('hrDashboardDetail'), NAME_DISCLOSURE_OPTIONAL),
  [`GET ${HR_DASHBOARD_BASE}/indicators/:code/export`]: read(
    fixed(['file'], 'hr-dashboard-routes.ts 下载：CSV 只取范围内明细行的 id、employeeId，成功交付前写操作日志'),
  ),
});
