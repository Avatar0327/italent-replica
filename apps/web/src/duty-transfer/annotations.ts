import type { DecisionAnnotation } from '../annotations/index.js';
export const notes: Record<string, DecisionAnnotation> = {
  'duty-transfers': {
    original:
      '组织员工 > 职责转交：指定被转交人设置接收人（立即 / 指定日期），或检查离职退休人员，' +
      '为最近三个月内离职或退休且仍有职责的人员补转交。另有“查看转交记录”，分为' +
      '全部 / 待生效 / 已完成三页签（规格 30 菜单页；待生效页签默认数据来源 =【职责转交】菜单、无状态列）。',
    decision:
      '转交记录只读。指定被转交人和检查离职退休人员均须有新建权、设置接收人按钮及接收人和转交日期编辑权。' +
      '已清空的职责补转交只可立即生效。' +
      '记录中不可见的字段与筛选项不显示。菜单按 DEC-577 挂在任职应用。',
    decisions: ['DEC-577', 'DEC-1174', 'DEC-1427', 'DEC-1447', 'DEC-1448'],
    level: 'L2',
  },
};
