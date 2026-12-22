// F-087-14c1 职责转交菜单文案（DEC-045）；枚举值照 packages/domain/src/employment/duty-transfer-menu.ts。
export const m = {
  title: '职责转交',
  records: '查看转交记录',
  tabs: { all: '全部转交记录', pending: '待生效转交记录', completed: '已完成转交记录' },
  columns: {
    employeeId: '被转交人',
    source: '数据来源',
    dutyType: '职责类型',
    dutyDetails: '职责描述',
    receiverId: '接收人',
    status: '转交状态',
    transferTime: '转交时间',
    transferDate: '转交日期',
    operatorId: '操作人',
  },
  status: { 0: '未完成', 1: '已完成', 2: '作废', 3: '草稿' } as Record<number, string>,
  source: { 1: '【职责转交】菜单', 2: '离职', 3: '调动', 4: '退休' } as Record<number, string>,
  dutyType: { 1: '组织角色', 2: '下属' } as Record<number, string>,
  refresh: '刷新',
  invalid: '转交记录读取结果无效，请刷新后重试',
};
