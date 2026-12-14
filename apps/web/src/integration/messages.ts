export const m = {
  title: '新员工融入',
  views: {
    initiated: '已发起员工',
    'due-soon': '即将到期任务',
    overdue: '过期未完成任务',
    tasks: '全部任务',
    'not-started': '未发起员工',
  },
  employee: '员工',
  employeeName: '姓名',
  employeeCode: '工号',
  name: '融入方案',
  status: '融入状态',
  startOn: '入职日期',
  completedAt: '完成日期',
  noFields: '当前没有可显示的字段',
  states: { active: '进行中', completed: '已完成', terminated: '已终止' },
  planDetail: '融入计划详情',
  tasks: '融入任务',
  taskName: '任务名称',
  stage: '阶段',
  taskStartOn: '开始日期',
  dueOn: '截止日期',
  taskStatus: '任务状态',
  taskStates: { scheduled: '未开始', open: '未完成', completed: '已完成', terminated: '已终止' },
  // F-651D：动作文案与原站一致性未验证（PR「与原站的一致性」）。
  actions: { terminate: '终止', restart: '重新发起', syncTaskText: '同步任务文本', remind: '催办' },
  actionDone: { terminate: '已终止', restart: '已重新发起', syncTaskText: '已同步任务文本', remind: '已催办' },
  // P2-2：409 重读后原动作已不在 availableActions（如已被他人终止），撤回本次冲突，按最新状态操作。
  actionGone: '计划状态已变化，原操作不再适用，请按最新状态操作。',
  // P2-4：同步每次最多 100 条，分批中途停下时提示进度与继续方式（{done} / {left} 为条数）。
  syncPartial:
    '任务文本分批同步未完成：已同步 {done} 条，还有 {left} 条未同步。请先处理上方提示，再点击「同步任务文本」继续同步剩余任务。',
  terminateConfirm: '确定终止该融入计划吗？未完成的任务将一并终止。',
  ok: '确定',
  cancel: '取消',
  taskActions: '操作',
};
