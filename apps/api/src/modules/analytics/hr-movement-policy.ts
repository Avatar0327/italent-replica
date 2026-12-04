/**
 * 看板与报表各按自身对象查看权和 <对象>.list 取数，任职可见谓词在 SQL 聚合前生效。
 * F-605 新增分项、分组和筛选按当前任职字段及范围裁剪，报表与文件共用投影。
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
        button: noButton('任职筛选、流动分项和事件分组使用任职对象与字段查看权'),
        scope: listScope('hrMovement.movementEmployment'),
        fields: fixed(keys, 'F-605 §6.1–6.3：任职 list 范围与字段权裁剪新增筛选、分项、事件分组和能力回执'),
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
      'groupBy',
    ],
    'F-605 §6.3：报表范围裁剪计数，任职字段另行裁剪分项、事件分组、能力和已应用条件',
  ),
  [`GET ${HR_MOVEMENT_BASE}/reports/:report/export`]: report(
    ['file'],
    'F-482 各月 / 各机构 XLSX；F-605 §7 员工流动、流入和流出 CSV 复用授权投影，' +
      '流出只下载获准的原因表或当前特征表。组织编制 CSV 只含授权编制对象行名、' +
      '方案口径七列和本级编制合计。同页面报表投影，成功操作日志提交后交付',
  ),
});
