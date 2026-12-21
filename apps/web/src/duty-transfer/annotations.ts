import type { DecisionAnnotation } from '../annotations/index.js';
export const notes: Record<string, DecisionAnnotation> = {
  'duty-transfers': {
    original:
      '组织员工 > 职责转交：指定被转交人设置接收人（立即 / 指定日期），另有“查看转交记录”：' +
      '全部 / 待生效 / 已完成三页签（规格 30 菜单页；待生效页签默认数据来源 =【职责转交】菜单、无状态列）。',
    decision:
      'F-087-14c1 先接菜单入口与转交记录三页签（只读，记录不可撤回）；入口按职责转交对象显隐，' +
      '被字段权限裁掉的列与筛选不显示；指定被转交人、设置接收人与提交拆 14c2。菜单位置按 DEC-577 挂任职应用。',
    decisions: ['DEC-577', 'DEC-1174', 'DEC-1427'],
    level: 'L2',
  },
};
