/**
 * BE-13a 三个只读看板 / 报表路由的 F-039 声明：权限都是各自对象的查看权（各入口以对象常量调 objectContext，再经 analyticsScope 解析同对象范围），
 * 范围按同一对象的数据范围解析（requestScope，页面编码 <对象>.list）。人员结构分析 / 员工结构报表在取数 SQL 里
 * 先叠加可见谓词再分组（hr-structure.ts structurePeople）；合同情况在每个组件的候选行上叠加（contract-board.ts boardRows）。
 * 响应只含固定键的计数、分组与 ID；报表的列由字典展开，单元格是范围内的计数 / 平均值。
 */
import { CONTRACT_BOARD_OBJECT, HR_STRUCTURE_OBJECT, HR_STRUCTURE_REPORT_OBJECT } from '@italent/domain';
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
const report = read(HR_STRUCTURE_REPORT_OBJECT, 'hrStructure.visibility');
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
    fixed(
      ['asOf', 'report', 'name', 'employType', 'hasDataPermission', 'columns', 'rows', 'summary'],
      'hr-structure-routes.ts 报表：固定键，单元格是范围内的计数 / 平均值',
    ),
  ),
  // F-482 导出（员工素质结构）：响应是 xlsx 文件，内容 = 同一份报表（同一对象查看权与数据范围裁剪），不新增授权项
  [`GET ${HR_STRUCTURE_BASE}/reports/:report/export`]: report(
    fixed(
      ['file'],
      'hr-structure-routes.ts 报表导出：xlsx 文件，行列与页面报表同一份范围内的计数 / 平均值；每次成功导出写一条对象操作日志',
    ),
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
