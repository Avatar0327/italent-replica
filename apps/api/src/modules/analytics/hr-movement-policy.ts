/**
 * BE-13b 人员流动分析看板 / 流动情况报表三个只读路由与 F-482 报表导出路由的 F-039 声明：权限是各自对象的查看权（入口以对象常量调
 * objectContext，再经 analyticsScope 解析同对象范围），范围按同一对象的数据范围解析（页面编码 <对象>.list）。
 * 取数 SQL 在时点 / 离职 / 入职 / 调动四类行集上先叠加可见谓词再计算（hr-movement.ts）。
 * 响应只含固定键的计数、分组与 ID；报表的列由离职类型 / 原因字典（零计数填 0）与职务序列字典展开，单元格是范围内的计数 / 比率。
 */
import { HR_MOVEMENT_OBJECT, HR_MOVEMENT_REPORT_OBJECT, MODULE_OBJECTS } from '@italent/domain';
import { defineTable } from '../../route-policy/index.js';
import { fixed, listScope, noButton, object } from '../../route-policy/presets.js';
import { HR_MOVEMENT_BASE } from './hr-movement-routes.js';
import { detailRows, NAME_DISCLOSURE_OPTIONAL } from './name-disclosure-policy.js';

const read = (code: string) => (fields: ReturnType<typeof fixed>, optional?: typeof NAME_DISCLOSURE_OPTIONAL) =>
  object({
    object: code,
    operation: 'view',
    button: noButton('看板 / 报表只读，按对象查看权'),
    scope: listScope('hrMovement.visibility'),
    fields,
    ...(optional ? { optional } : {}),
  });
const board = read(HR_MOVEMENT_OBJECT);
const report = (keys: readonly string[], description: string) =>
  object({
    ...read(HR_MOVEMENT_REPORT_OBJECT)(fixed(keys, description)),
    optional: {
      movementEmployment: object({
        object: MODULE_OBJECTS.employmentRecord.code,
        operation: 'view',
        button: noButton('任职筛选和流动分项使用任职对象与字段查看权'),
        scope: listScope('hrMovement.movementEmployment'),
        fields: fixed(keys, 'F-605 §6.1–6.3：任职 list 范围与字段权裁剪新增筛选、分项和能力回执'),
      }),
    },
  });

export const HR_MOVEMENT_POLICIES = defineTable('hr-movement', {
  [`GET ${HR_MOVEMENT_BASE}`]: board(
    fixed(['asOf', 'hasDataPermission', 'components'], 'hr-movement-routes.ts 概览：固定键，组件值是范围内的计数'),
  ),
  [`GET ${HR_MOVEMENT_BASE}/components/:code`]: board(detailRows('hrMovementDetail'), NAME_DISCLOSURE_OPTIONAL),
  [`GET ${HR_MOVEMENT_BASE}/components/:code/export`]: board(
    fixed(['file'], 'hr-movement-routes.ts 下载：CSV 固定为范围内明细的 id、employeeId、organizationId'),
  ),
  [`GET ${HR_MOVEMENT_BASE}/reports/:report`]: report(
    [
      'asOf',
      'report',
      'name',
      'kind',
      'year',
      'month',
      'hasDataPermission',
      'tables',
      'capabilities',
      'employType',
      'recordStartFrom',
      'recordStartTo',
    ],
    'F-605 §6.3：报表范围裁剪计数，任职字段另行裁剪分项、能力和已应用条件',
  ),
  [`GET ${HR_MOVEMENT_BASE}/reports/:report/export`]: report(
    ['file'],
    'F-482 / F-605 §7：员工流动 CSV、各月及各机构 XLSX 复用授权投影，成功日志提交后交付',
  ),
});
