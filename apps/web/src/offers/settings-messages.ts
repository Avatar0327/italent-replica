// 目录顺序按 R2a/10-settings-index；摘要仅显示已读取的当前值，不提供写入口。
export interface SettingSummary {
  id: string;
  title: string;
  group: 'Offer管理' | '入职';
  labels?: string[];
  path?: string;
  field?: string;
  columns?: Record<string, string>;
  note?: string;
}
const offer = (id: string, title: string, content: Omit<SettingSummary, 'id' | 'title' | 'group'>): SettingSummary => ({
  id,
  title,
  group: 'Offer管理',
  ...content,
});
const entry = (id: string, title: string, content: Omit<SettingSummary, 'id' | 'title' | 'group'>): SettingSummary => ({
  id,
  title,
  group: '入职',
  ...content,
});
export const authorizationModes = [
  '按应聘职位及管理单元授权',
  '按应聘职位或管理单元授权',
  '按管理人或管理单元授权',
  '仅按应聘职位授权',
  '仅按管理单元授权',
  '仅按管理人授权',
];
export const settings: SettingSummary[] = [
  offer('reasons', 'Offer拒绝/取消入职原因', {
    path: 'offers/dictionaries/refusal-reasons',
    columns: { name: '名称', code: '编码', displayOrder: '顺序号', enabled: '状态' },
    note: '此处仅列出 Offer 拒绝原因。',
  }),
  offer('sync', 'Offer同步规则', {
    labels: [
      '应聘者自动生成Offer',
      '招聘简历信息同步到待入职',
      'Offer自动同步待入职',
      '同步时机',
      '其他同步时机',
      '在职实习生正式Offer同步待入职',
      '接受Offer同步试工管理',
      '取消入职联动已拒绝Offer',
    ],
  }),
  offer('edit-send', 'Offer编辑和发送', {
    labels: [
      '发送前须审批：校招',
      '发送前须审批：社招',
      '发送前须审批：实习',
      '必审字段',
      '审批通过后允许编辑',
      '审批通过后允许再次发起审批',
      '发送时显示前次抄送/密送',
      'Offer附件加密',
      '候选人电子签完成才视为接受',
    ],
  }),
  offer('headcount', 'Offer受招聘需求人数管控', {
    labels: ['使用招聘需求对Offer管控'],
    note: '剩余Offer数 = 需求人数 - 已到岗人数 - 流程中的Offer数。',
  }),
  offer('templates', 'Offer模板', {
    note: 'Offer 邮件外发将在 v1.1 提供。',
  }),
  offer('validity', '链接有效期', { labels: ['接受/拒绝链接有效期'] }),
  offer('authorization', 'Offer管理授权模式', {
    labels: ['当前授权模式'],
    note: `可选模式包括${authorizationModes.join('、')}。`,
  }),
  offer('matching', 'Offer表单匹配规则', { labels: ['按Offer类型匹配表单'] }),
  entry('collection', '入职信息采集规则', {
    labels: [
      '信息采集填写模板',
      '信息采集通知模板',
      '信息采集自动发送',
      '信息采集催办',
      '信息采集启用审批流',
      '信息采集登录',
    ],
  }),
  entry('entry-auth', '入职管理授权模式', {
    labels: ['当前授权模式'],
  }),
  entry('preparations', '入职准备事项', {
    path: 'onboarding/preparation-items',
    field: 'preparationItems',
    columns: { code: '编码', name: '待办事项', enabled: '状态' },
  }),
  entry('reminders', '入职准备发起/催办设置', {
    labels: ['自动发起入职准备', '入职准备发起规则', '自动催办入职准备事项'],
  }),
  entry('requirements', '入职必备事项设置', {
    labels: ['入职信息采集必须完成', '入职材料必须提交', '入职准备事项必须完成'],
  }),
  entry('welcome', '欢迎信', {
    labels: ['启用模板'],
  }),
  entry('qr', '扫码添加待入职方案', {
    path: 'onboarding/add-schemes',
    field: 'addSchemes',
    columns: { name: '方案名称', validityDays: '有效期（天）', enabled: '状态' },
  }),
  entry('handbook', '入职手册/扫码报到配置', {
    labels: ['入职手册', '扫码报到页面'],
  }),
  entry('email', '生成邮箱规则', {
    labels: ['自动生成邮箱', '生成邮箱阶段', '待入职阶段生成时机'],
    path: 'employment/entry-email-rules',
    field: 'entryEmailRules',
    columns: { priority: '优先级', name: '规则名称', enabled: '状态' },
  }),
  entry('integration', '新员工融入设置', {
    path: 'onboarding/integration/schemes',
    field: 'integrationSchemes',
    columns: { priority: '优先级', name: '方案名称', description: '方案说明' },
  }),
  entry('materials', '材料设置', {
    path: 'onboarding/material-rules',
    field: 'materialRules',
    columns: { priority: '优先级', name: '材料规则名称', enabled: '状态' },
  }),
  entry('rehire', '重聘/返聘规则', {
    labels: ['重聘/返聘判定信息', '重聘入职方式', '不允许离职人员证件类型+证件号码重复'],
  }),
  entry('other', '其他设置', {
    labels: [
      '新员工融入自动发起',
      '新员工自我介绍',
      '适用部门范围',
      '入职流程电子签发起时机',
      '入职准备事项启用免登录',
      '入职材料提交催办',
    ],
  }),
];
