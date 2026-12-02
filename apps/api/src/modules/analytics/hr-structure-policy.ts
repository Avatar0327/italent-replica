/**
 * BE-13a 三个只读看板 / 报表路由的 F-039 声明：权限都是各自对象的查看权（各入口以对象常量调 objectContext，再经 analyticsScope 解析同对象范围），
 * 范围按同一对象的数据范围解析（requestScope，页面编码 <对象>.list）。人员结构分析 / 员工结构报表在取数 SQL 里
 * 先叠加可见谓词再分组（hr-structure.ts structurePeople）；合同情况在每个组件的候选行上叠加（contract-board.ts boardRows）。
 * 响应只含固定键的计数、分组与 ID；报表的列由字典展开，单元格是范围内的计数 / 平均值。
 */
import {
  CONTRACT_BOARD_OBJECT,
  HR_STRUCTURE_OBJECT,
  HR_STRUCTURE_REPORT_OBJECT,
  MODULE_OBJECTS,
} from '@italent/domain';
import { defineTable } from '../../route-policy/index.js';
import { fixed, listScope, noButton, object } from '../../route-policy/presets.js';
import { CONTRACT_BOARD_BASE } from './contract-board-routes.js';
import { HR_STRUCTURE_BASE } from './hr-structure-routes.js';
import { detailRows, NAME_DISCLOSURE_OPTIONAL } from './name-disclosure-policy.js';

const read =
  (code: string, predicate: string, guards?: readonly string[]) =>
  (fields: ReturnType<typeof fixed>, optional?: typeof NAME_DISCLOSURE_OPTIONAL) =>
    object({
      object: code,
      operation: 'view',
      button: noButton('看板 / 报表只读，按对象查看权'),
      scope: listScope(predicate),
      fields,
      ...(guards ? { guards } : {}),
      ...(optional ? { optional } : {}),
    });
const board = read(HR_STRUCTURE_OBJECT, 'hrStructure.visibility', ['hrStructure.candidates']);
const report = (keys: readonly string[], description: string) =>
  object({
    ...read(HR_STRUCTURE_REPORT_OBJECT, 'hrStructure.visibility')(fixed(keys, description)),
    optional: {
      positionEmployment: object({
        object: MODULE_OBJECTS.employmentRecord.code,
        operation: 'view',
        button: noButton('任职结构的类别、来源只在有源对象及字段查看权时披露'),
        scope: listScope('hrStructure.positionEmployment'),
        fields: fixed(keys, 'F-605 §6.1–6.2：仅按任职记录 list 范围与对应字段查看权投影类别和来源列'),
      }),
    },
  });
const contract = read(CONTRACT_BOARD_OBJECT, 'contractBoard.visibility', [
  'contractBoard.candidates',
  'contractBoard.linkage',
]);

export const HR_STRUCTURE_POLICIES = defineTable('hr-structure', {
  [`GET ${HR_STRUCTURE_BASE}`]: board(
    fixed(['asOf', 'hasDataPermission', 'components'], 'hr-structure-routes.ts 概览：固定键，组件值是范围内的计数'),
  ),
  [`GET ${HR_STRUCTURE_BASE}/components/:code`]: board(detailRows('hrStructureDetail'), NAME_DISCLOSURE_OPTIONAL),
  [`GET ${HR_STRUCTURE_BASE}/components/:code/export`]: board(
    fixed(['file'], 'hr-structure-routes.ts 下载：CSV 固定为范围内明细的 id、employeeId、organizationId'),
  ),
  [`GET ${HR_STRUCTURE_BASE}/reports/:report`]: report(
    ['asOf', 'report', 'name', 'employType', 'hasDataPermission', 'columns', 'rows', 'summary'],
    'F-605 §6.2：固定报表键，任职类别与来源计数再按当前任职字段及范围裁剪',
  ),
  // F-482 素质结构 XLSX、F-605 任职结构 CSV 共用报表查看对象及各自页面投影。
  [`GET ${HR_STRUCTURE_BASE}/reports/:report/export`]: report(
    ['file'],
    'F-482 / F-605 §7：素质 XLSX 或任职 CSV，复用对应报表的授权行列，成功日志提交后交付',
  ),
});

export const CONTRACT_BOARD_POLICIES = defineTable('contract-board', {
  [`GET ${CONTRACT_BOARD_BASE}`]: contract(
    fixed(
      ['asOf', 'changeFrom', 'changeTo', 'hasDataPermission', 'components'],
      'contract-board-routes.ts 概览：有效变动日期与范围内的组件计数',
    ),
  ),
  [`GET ${CONTRACT_BOARD_BASE}/components/:code`]: contract(
    detailRows('contractBoardDetail'),
    NAME_DISCLOSURE_OPTIONAL,
  ),
  [`GET ${CONTRACT_BOARD_BASE}/components/:code/export`]: contract(
    fixed(
      ['file'],
      'contract-board-routes.ts 下载：CSV 只取范围内明细行的 id、employeeId、organizationId，成功交付前写操作日志',
    ),
  ),
});
