import type { DecisionAnnotation } from '../annotations/index.js';
export const notes: Record<string, DecisionAnnotation> = {
  offers: {
    original: '组织员工 > 任职管理 > Offer管理；组织员工 > 设置 > Offer管理 / 入职。列表含10个视图，点姓名打开右抽屉。',
    decision:
      'Offer列表与详情已接真实读口；名称随对应ID字段权裁剪，缺失名称显示--。查看邮件在新标签打开。' +
      '设置摘要按权限读取，未接入的值显示--。Offer 邮件外发和候选人采集链接将在 v1.1 提供。',
    decisions: ['DEC-456', 'DEC-489', 'DEC-532', 'DEC-533', 'DEC-537', 'DEC-538', 'DEC-1162'],
    level: 'L2',
  },
};
