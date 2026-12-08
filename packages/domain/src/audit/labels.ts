/**
 * 审计日志的显示元数据（docs/02_业务建模/20 §2：数据变更日志列「应用」「对象」「变更内容」）。
 * 字段中文名照搬原站任职记录字段（docs/02_业务建模/07 §3.1、15），未登记的字段按编码原样显示，不猜中文名。
 */

import {
  TALENT_REVIEW_APP_LABEL,
  TALENT_REVIEW_OBJECT_LABELS,
  TALENT_REVIEW_OBJECTS,
  type TalentReviewObject,
} from '../talent-review/catalog.js';
import {
  SUCCESSION_APP_LABEL,
  SUCCESSION_OBJECT_LABELS,
  SUCCESSION_OBJECTS,
  type SuccessionObject,
} from '../succession/catalog.js';

export interface AuditObjectMeta {
  readonly label: string;
  readonly app: string;
}

const ORG_PEOPLE = '组织员工';
const APPROVAL = '审批中心';
const ENTERPRISE = '企业设置';
const SURVEY360 = '360度评估';
const TALENT = '人才标准';
const IDP = '个人发展计划';
const QUALIFICATION = '任职资格';
const EVALUATION = '人才评定';

/** R3-T04 人才盘点：对象中文名随领域目录登记，后续 PR 不再改本文件。 */
const TALENT_REVIEW_META = Object.fromEntries(
  (Object.keys(TALENT_REVIEW_OBJECTS) as TalentReviewObject[]).map((key) => [
    TALENT_REVIEW_OBJECTS[key].code,
    { label: TALENT_REVIEW_OBJECT_LABELS[key], app: TALENT_REVIEW_APP_LABEL },
  ]),
);

/** R3-T05 继任管理：同上，对象中文名随领域目录登记。 */
const SUCCESSION_META = Object.fromEntries(
  (Object.keys(SUCCESSION_OBJECTS) as SuccessionObject[]).map((key) => [
    SUCCESSION_OBJECTS[key].code,
    { label: SUCCESSION_OBJECT_LABELS[key], app: SUCCESSION_APP_LABEL },
  ]),
);

const OBJECTS: Readonly<Record<string, AuditObjectMeta>> = {
  ...TALENT_REVIEW_META,
  ...SUCCESSION_META,
  'job-sequence-sync': { label: '任职序列同步任务', app: ORG_PEOPLE },
  'employment-record': { label: '任职记录', app: ORG_PEOPLE },
  'employment-business': { label: '任职业务', app: ORG_PEOPLE },
  employment_employee: { label: '员工信息', app: ORG_PEOPLE },
  employment_settings: { label: '任职设置', app: ORG_PEOPLE },
  employment_custom_field: { label: '自定义字段', app: ORG_PEOPLE },
  organization: { label: '组织单元', app: ORG_PEOPLE },
  'org-legal-entity': { label: '部门法人归属', app: ORG_PEOPLE },
  'org-adjustment-run': { label: '组织调整任职联动', app: ORG_PEOPLE },
  org_setting: { label: '组织设置', app: ORG_PEOPLE },
  org_code_reservation: { label: '组织编码', app: ORG_PEOPLE },
  org_import_result: { label: '组织导入', app: ORG_PEOPLE },
  'transfer-request': { label: '调动申请', app: ORG_PEOPLE },
  transfer_settings: { label: '调动设置', app: ORG_PEOPLE },
  transfer_form: { label: '调动表单', app: ORG_PEOPLE },
  'exit-request': { label: '离职申请', app: ORG_PEOPLE },
  'exit-cancellation': { label: '撤销的离职记录', app: ORG_PEOPLE },
  'exit-account-task': { label: '离退休账号处理任务', app: ORG_PEOPLE },
  'exit-effect': { label: '离职下游效果', app: ORG_PEOPLE },
  'employment-late-skip': { label: '迟到调动未同步提醒', app: ORG_PEOPLE },
  'duty-transfer-record': { label: '职责转交记录', app: ORG_PEOPLE },
  employment_form: { label: '用工形式字典', app: ORG_PEOPLE },
  employment_type: { label: '人员类别', app: ORG_PEOPLE },
  exit_dictionary: { label: '离职字典', app: ORG_PEOPLE },
  offer: { label: 'Offer', app: ORG_PEOPLE },
  offer_dictionary: { label: 'Offer 字典', app: ORG_PEOPLE },
  'onboarding-integration-task-pool': { label: '融入任务池', app: ORG_PEOPLE },
  'onboarding-integration-scheme': { label: '融入方案', app: ORG_PEOPLE },
  'onboarding-add-scheme': { label: '添加方案', app: ORG_PEOPLE },
  'onboarding-public-code': { label: '扫码添加码', app: ORG_PEOPLE },
  'onboarding-integration-plan': { label: '融入计划', app: ORG_PEOPLE },
  'onboarding-welcome-letter': { label: '欢迎信模板', app: ORG_PEOPLE },
  'onboarding-handbook': { label: '入职手册', app: ORG_PEOPLE },
  offer_batch_approval: { label: 'Offer 批量审批单', app: ORG_PEOPLE },
  // BE-7 兼职（R2-T05 §7.4）：兼职记录（含期限链）与兼职申请
  'employment-part-time': { label: '兼职记录', app: ORG_PEOPLE },
  'part-time-request': { label: '兼职申请', app: ORG_PEOPLE },
  // R2-T08 BE-10a 组织调整（§9.4）：申请单与组织明细；其余明细分区随各自批次登记
  'org-adjustment': { label: '组织调整申请', app: ORG_PEOPLE },
  'org-adjustment-item': { label: '组织调整明细', app: ORG_PEOPLE },
  // R2 BE-5d2 意向退休日期申请（审计动作 retirement_intention.*）
  'retirement-intention': { label: '意向退休申请', app: ORG_PEOPLE },
  // R2 BE-8a 黑名单与离职自动加黑规则（规则是配置类，见下方 AUDIT_CONFIG_OBJECT_TYPES）
  blacklist: { label: '黑名单', app: ORG_PEOPLE },
  blacklist_rule: { label: '离职自动加黑规则', app: ORG_PEOPLE },
  // R2 BE-8b1 离职交接事项设置（配置类，见下方 AUDIT_CONFIG_OBJECT_TYPES）
  exit_handover_item: { label: '离职交接事项', app: ORG_PEOPLE },
  // R2 BE-8b2 离职交接申请与事项办理（审计动作 exit_handover.*）
  'exit-handover-request': { label: '离职交接申请', app: ORG_PEOPLE },
  'exit-handover-request-item': { label: '离职交接事项', app: ORG_PEOPLE },
  // R2 BE-5c1a 退休：预计退休日期规则与个人身份字典（配置类，见下方 AUDIT_CONFIG_OBJECT_TYPES）
  retirement_rule: { label: '退休规则', app: ORG_PEOPLE },
  retirement_identity_type: { label: '个人身份字典', app: ORG_PEOPLE },
  'establishment-scheme': { label: '编制方案', app: ORG_PEOPLE },
  'establishment-capacity': { label: '编制', app: ORG_PEOPLE },
  'TenantBase.EmploymentContract': { label: '合同协议', app: ORG_PEOPLE },
  'TenantBase.EmployeeInformation': { label: '员工信息', app: ORG_PEOPLE },
  'TenantBase.PersonalInformationChange': { label: '个人信息变更申请', app: ORG_PEOPLE },
  // F-489：统计报表导出日志的对象（F-482）；名称取原站菜单“流动情况报表 / 员工结构报表”（规格 35 B53 / B54）
  'TenantBase.HrMovementReport': { label: '流动情况报表', app: ORG_PEOPLE },
  'TenantBase.HrStructureReport': { label: '员工结构报表', app: ORG_PEOPLE },
  'approval-instance': { label: '审批单', app: APPROVAL },
  'approval-task': { label: '审批任务', app: APPROVAL },
  'approval-process': { label: '审批流程', app: APPROVAL },
  'approval-public-variable': { label: '公共变量', app: APPROVAL },
  'approval-application-variable': { label: '应用变量', app: APPROVAL },
  'approval-matrix': { label: '审批矩阵', app: APPROVAL },
  'approval-matrix-row': { label: '审批矩阵规则行', app: APPROVAL },
  'approval-exception-admin': { label: '异常管理员', app: APPROVAL },
  tenant: { label: '租户', app: ENTERPRISE },
  tenant_setting: { label: '租户配置', app: ENTERPRISE },
  tenant_user: { label: '用户', app: ENTERPRISE },
  permission_admin: { label: '管理员', app: ENTERPRISE },
  permission_profile: { label: '身份', app: ENTERPRISE },
  permission_grant: { label: '用户授权', app: ENTERPRISE },
  permission_mou: { label: '管理单元', app: ENTERPRISE },
  // F-141 ⑤（DEC-500）：数据范围相关对象；筛选仍按编码（audit/routes.ts），中文名只用于展示
  permission_user_app_scope: { label: '用户数据范围', app: ENTERPRISE },
  permission_identity_scope: { label: '身份看全部范围', app: ENTERPRISE },
  permission_scope_policy: { label: '数据范围策略', app: ENTERPRISE },
  permission_scope_app: { label: '数据范围应用', app: ENTERPRISE },
  permission_dynamic_org_grant: { label: '动态组织授权', app: ENTERPRISE },
  license_pool: { label: '许可', app: ENTERPRISE },
  audit_retention: { label: '日志保留期', app: ENTERPRISE },
  'esign-template': { label: '电子签署模板', app: ORG_PEOPLE },
  'esign-scene-settings': { label: '签署场景设置', app: ORG_PEOPLE },
  'survey360-settings': { label: '360设置', app: SURVEY360 },
  'survey360-person': { label: '360人员', app: SURVEY360 },
  'survey360-role': { label: '评价角色', app: SURVEY360 },
  'survey360-sync-conflict': { label: '人员同步冲突', app: SURVEY360 },
  'survey360-questionnaire': { label: '套卷', app: SURVEY360 },
  'survey360-activity': { label: '360活动', app: SURVEY360 },
  'survey360-object': { label: '评价对象', app: SURVEY360 },
  'survey360-relation': { label: '评价关系', app: SURVEY360 },
  'survey360-confirmation': { label: '评价关系确认', app: SURVEY360 },
  'survey360-sheet': { label: '答卷', app: SURVEY360 },
  'TalentCenter.DimensionLibrary': { label: '指标库', app: TALENT },
  'TalentCenter.Category': { label: '指标库分类', app: TALENT },
  'TalentCenter.DescriptionType': { label: '发展建议类型', app: TALENT },
  'TalentCenter.Dimension': { label: '指标', app: TALENT },
  'TalentCenter.TalentCriterionCategory': { label: '人才标准分类', app: TALENT },
  'TalentCenter.TalentCriterion': { label: '人才标准', app: TALENT },
  'TalentCenter.TalentCriterionModelImage': { label: '潜力模型图', app: TALENT },
  'Qualification.EmploymentCategoryClassify': { label: '任职类别分类', app: QUALIFICATION },
  'Qualification.EmploymentCategory': { label: '任职类别', app: QUALIFICATION },
  'Qualification.Level': { label: '层级', app: QUALIFICATION },
  'Qualification.EmploymentLevel': { label: '任职级别', app: QUALIFICATION },
  'Qualification.TargetType': { label: '指标类型', app: QUALIFICATION },
  'Qualification.Target': { label: '指标', app: QUALIFICATION },
  'Qualification.GradeScheme': { label: '等级方案', app: QUALIFICATION },
  'Qualification.TargetGradeDescription': { label: '指标等级描述', app: QUALIFICATION },
  'Qualification.CodingRule': { label: '编码规则', app: QUALIFICATION },
  'Qualification.QualificationStandard': { label: '任职资格标准', app: QUALIFICATION },
  'Qualification.DevelopmentChannel': { label: '发展通道', app: QUALIFICATION },
  'TEvaluation.ActivityType': { label: '活动类型', app: EVALUATION },
  'TEvaluation.ActivityCycle': { label: '活动周期', app: EVALUATION },
  'TEvaluation.GeneralScoreItem': { label: '通用评分项', app: EVALUATION },
  'TEvaluation.ReviewGroup': { label: '评审组', app: EVALUATION },
  'TEvaluation.EvaluationForm': { label: '评价表', app: EVALUATION },
  'TEvaluation.EvaluationActivity': { label: '评定活动', app: EVALUATION },
  'TEvaluation.StaffEvaluationData': { label: '员工评定数据', app: EVALUATION },
  'TEvaluation.EvaluationIndicatorsDetail': { label: '指标明细', app: EVALUATION },
  'TEvaluation.EvaluationSessions': { label: '评审场次', app: EVALUATION },
  'TEvaluation.EvaluationSessionsDetail': { label: '评审场次明细', app: EVALUATION },
  'TEvaluation.EvaluationRecord': { label: '评委评审记录', app: EVALUATION },
  'TEvaluation.EvaluationRecordDetail': { label: '评委评审明细', app: EVALUATION },
  'IDP.IDPProcess': { label: '发展计划流程', app: IDP },
  'IDP.SubProcess': { label: '子流程', app: IDP },
  'IDP.IDPTemplate': { label: '发展计划模板', app: IDP },
  'IDP.IDPTemplateModule': { label: '发展计划模块', app: IDP },
  'IDP.IDPTemplateCommonGoal': { label: '模板通用目标', app: IDP },
  'IDP.Idp': { label: '发展计划', app: IDP },
  'IDP.IdpGoal': { label: '发展目标', app: IDP },
  'IDP.Task': { label: '目标任务', app: IDP },
  'IDP.GoalReview': { label: '目标回顾', app: IDP },
  'IDP.Analysis': { label: '综述', app: IDP },
  'IDP.Review': { label: '回顾', app: IDP },
  'IDP.TutorShip': { label: '带教信息', app: IDP },
  'IDP.Career': { label: '职业发展信息', app: IDP },
  'IDP.WorkShift': { label: '轮岗信息', app: IDP },
};

/** 对象编码前缀 → 应用（未单独登记的对象按所属模块归类）。 */
const APP_PREFIXES: readonly (readonly [string, string])[] = [
  ['approval', APPROVAL],
  ['permission', ENTERPRISE],
  ['tenant', ENTERPRISE],
  ['license', ENTERPRISE],
  ['audit', ENTERPRISE],
  ['survey360', SURVEY360],
];

export function auditObjectMeta(objectType: string): AuditObjectMeta {
  const known = OBJECTS[objectType];
  if (known) return known;
  const app = APP_PREFIXES.find(([prefix]) => objectType.startsWith(prefix))?.[1] ?? ORG_PEOPLE;
  return { label: objectType, app };
}

/** 数据变更日志「应用」筛选的取值：已登记对象的应用 + 按前缀归类的应用 + 兜底的「组织员工」。 */
export const AUDIT_APPS: readonly string[] = [
  ...new Set([...Object.values(OBJECTS).map((meta) => meta.app), ...APP_PREFIXES.map(([, app]) => app), ORG_PEOPLE]),
];

export interface AuditAppScope {
  /** 登记在 OBJECTS 里、属于该应用的对象编码。 */
  readonly types: readonly string[];
  /** 未登记的对象按编码前缀归入该应用。 */
  readonly prefixes: readonly string[];
  /** 全部已登记对象编码（前缀与兜底只对未登记的对象生效）。 */
  readonly registered: readonly string[];
  /** 兜底应用：既未登记、也不带任何前缀的对象。 */
  readonly fallback: boolean;
  /** 兜底时需要排除的全部前缀。 */
  readonly allPrefixes: readonly string[];
}

/** 把「应用」翻译成对象编码的匹配条件，口径与 auditObjectMeta 完全一致（供 SQL 筛选使用）。 */
export function auditAppScope(app: string): AuditAppScope {
  const registered = Object.keys(OBJECTS);
  return {
    types: registered.filter((type) => OBJECTS[type]!.app === app),
    prefixes: APP_PREFIXES.filter(([, name]) => name === app).map(([prefix]) => prefix),
    registered,
    fallback: app === ORG_PEOPLE,
    allPrefixes: APP_PREFIXES.map(([prefix]) => prefix),
  };
}

/** 任职记录（及引用同名字段的组织、调动等对象）的字段中文名。 */
const FIELD_LABELS: Readonly<Record<string, string>> = {
  lateSkipHint: '需补处理',
  lateSkipTarget: '未同步的申请',
  lateSkipFields: '未同步的字段',
  earlyEnabled: '启用提前停用',
  basis: '停用基准',
  time: '指定时刻',
  inReview: '审批中也停用',
  restoreRequested: '改期或撤销恢复请求',
  autoRevision: '自动停用账号版本',
  recipientUserIds: '待办接收人',
  handlerUserId: '办理人',
  attempts: '执行次数',
  departmentId: '部门',
  companyId: '法人公司',
  positionId: '职位',
  postId: '职务',
  levelId: '职级',
  gradeId: '职等',
  place: '工作地点',
  placeRegionCode: '工作地省份',
  nativeRegionCode: '籍贯省份',
  directManagerId: '直线经理',
  dottedManagerId: '虚线经理',
  employmentType: '人员类别',
  employmentSource: '人员来源',
  workYearCompanyBefore: '司龄校正值（年）',
  employmentForm: '用工形式',
  identityLabel: '身份类型',
  sequenceId: '职务序列',
  professionalLineId: '专业条线',
  isKeyPerson: '是否关键人员',
  dimension1: '预置编制维度1',
  dimension2: '预置编制维度2',
  dimension3: '预置编制维度3',
  dimension4: '预置编制维度4',
  dimension5: '预置编制维度5',
  jobNumber: '工号',
  remarks: '备注',
  deleteReason: '删除原因',
  staffId: '任职ID',
  startDate: '开始日期',
  effectiveDate: '生效日期',
  lastWorkDate: '最后工作日',
  // R2-T04 退休（审计动作 retirement.* / employment.retirement.*）
  retireType: '退休类型',
  reEmployed: '是否同时返聘',
  dailyWageStandard: '日工资标准',
  expectedRetirementDate: '预计退休日期',
  expectedRetirementConfirmed: '预计退休日期已核准',
  earliestRetirementDate: '最早退休日期',
  latestRetirementDate: '最晚退休日期',
  flexibleRangeConfirmed: '弹性退休范围已核准',
  actualRetirementDate: '实际退休日期',
  // 5b 同时返聘（employment.retirement.rehired）
  rehireBusinessId: '返聘业务',
  rehireDate: '返聘日期',
  retirementEffectiveDate: '退休生效日期',
  rehireContractId: '返聘合同',
  initiatorUserId: '发起人',
  // R2 BE-5d2 意向退休日期申请
  intendedDate: '意向退休日期',
  expectedDateSnapshot: '申请时预计退休日期',
  earliestSnapshot: '申请时最早退休日期',
  latestSnapshot: '申请时最晚退休日期',
  stopDate: '结束日期',
  entryDate: '入职日期',
  kind: '业务类型',
  mode: '发起方式',
  transferTypeCode: '调动类型',
  reasonCode: '调动原因',
  changeType: '变动类型',
  employeeStatus: '人员状态',
  entryStatus: '入职状态',
  isDepartmentHead: '是否部门负责人',
  // BE-7 兼职（`31` §1、R2d / R2f1 表单字段名）
  partTimeType: '任职类型',
  endDate: '结束日期',
  originalEndDate: '原定结束日期',
  institutionId: '兼职机构',
  requestSource: '申请来源',
  requestRemark: '申请备注',
  serviceStatus: '任职状态',
  isStoreManager: '是否店长',
  employType: '雇佣关系',
  state: '状态',
  status: '状态',
  name: '名称',
  options: '选项',
  shortName: '简称',
  code: '编码',
  // F-326 变量字段（设计 §4.5）：编码、名称、状态已在上方
  dataType: '数据类型',
  defaultValue: '默认值',
  usageScopes: '适用范围',
  description: '描述',
  appId: '应用',
  establishedOn: '成立日期',
  personInChargeId: '负责人',
  hrbpId: 'HRBP',
  shopOwnerId: '店长',
  location: '地点',
  enabled: '启用',
  employeeId: '员工',
  value: '取值',
  // R3-T01 人才标准（`23` §2.1 字段名）
  libraryId: '指标库',
  definition: '定义',
  categoryId: '分类',
  ownerId: '所属人',
  ownerOrgId: '所属管理单元',
  grades: '等级描述',
  behaviors: '行为描述',
  suggestions: '发展建议',
  questions: '面试问题',
  abilityNote: '能力说明',
  potentialNote: '潜力说明',
  experienceNote: '经历说明',
  achievementNote: '成就说明',
  modelImage: '潜力模型图',
  filename: '文件名称',
  contentType: '文件格式',
  byteSize: '文件大小',
  sha256: '文件哈希',
  // F-079（#172 审查 P3，DEC-374⑦）
  displayOrder: '显示顺序',
  syncQualification: '同步任职资格子集',
  createdBy: '创建人',
  // F-185：职业发展三个目标字段与“当前”任职快照（DEC-543 / DEC-615）
  targetProfessionalLineId: '发展条线',
  targetLevelId: '拟晋升职级',
  targetPostId: '拟晋升职务',
  currentLevelId: '当前职级',
  currentPositionId: '当前职位',
  currentPostId: '当前职务',
  // R2-T08 BE-10a 组织调整申请的头字段（code / name / shortName 等沿用上方已登记的同名字段）
  subject: '调整主题',
  approvalSubjectOrgId: '审批主体组织',
  content: '调整内容',
  scopeNote: '调整范围',
  approvalStatus: '审批状态',
  executionStatus: '执行状态',
  executionNote: '执行备注',
  // F-222：codex-F185b B1/B2 的 Offer 批量审批单功能权限原文。
  PartDisAgree: '部分不同意',
  AllDisAgree: '全部不同意',
  // R2-T09a 职责转交记录（结构照原站 DutyTransferCommon）
  receiverId: '接收人',
  dutyType: '职责类型',
  dutyDetails: '职责描述',
  transferDate: '转交日期',
  failureCode: '失败原因',
  // F-481 调动电子签署：签署模板（code / name / status 沿用上方同名字段）与场景设置
  body: '模板正文',
  sortOrder: '显示顺序',
  scene: '签署场景',
  validityDays: '签署有效期（天）',
  remindBeforeExpiry: '到期前自动提醒',
};

/** 职责转交菜单的审计动作（R2-T09a）：设置 / 改期 / 撤回 / 到期执行成功或失败；改写组织与任职的审计由执行入口照常写。 */
export const DUTY_TRANSFER_AUDIT_ACTIONS = [
  'duty_transfer.menu.scheduled',
  'duty_transfer.menu.rescheduled',
  'duty_transfer.menu.voided',
  'duty_transfer.menu.completed',
  'duty_transfer.menu.failed',
] as const;

/** 组织调整的审计动作（R2-T08 §9.4）；被调端口各自的 org.* / employment.* / transfer.* 审计照常写，带 trigger。 */
export const ORG_ADJUSTMENT_AUDIT_ACTIONS = [
  'org-adjustment.create',
  'org-adjustment.update',
  'org-adjustment.void',
  'org-adjustment.submit',
  'org-adjustment.withdraw',
  'org-adjustment.resubmit',
  'org-adjustment.rebase',
  'org-adjustment.item.create',
  'org-adjustment.item.update',
  'org-adjustment.item.delete',
  'org-adjustment.item.in-place',
  'employment.org-adjustment.linkage.pending',
  'org-adjustment.approved',
  'org-adjustment.rejected',
  'org-adjustment.disapproved',
  'org-adjustment.execution.scheduled',
  'org-adjustment.execution.started',
  'org-adjustment.execution.group.succeeded',
  'org-adjustment.execution.group.failed',
  'org-adjustment.execution.group.retry',
  'org-adjustment.execution.takeover',
  'org-adjustment.execution.completed',
] as const;

export function auditFieldLabel(field: string): string {
  return FIELD_LABELS[field] ?? field;
}

/** 引用字段：写入时把编号解析成当时的名称，日志冻结当时的显示值（原站变更内容记的是名称）。 */
export const AUDIT_REFERENCE_KINDS = [
  'org',
  'position',
  'post',
  'level',
  'grade',
  'sequence',
  'professionalLine',
  'employee',
  'employmentType',
] as const;
export type AuditReferenceKind = (typeof AUDIT_REFERENCE_KINDS)[number];

const REFERENCE_FIELDS: Readonly<Record<string, AuditReferenceKind>> = {
  departmentId: 'org',
  orgId: 'org',
  ownerOrgId: 'org',
  positionId: 'position',
  postId: 'post',
  levelId: 'level',
  gradeId: 'grade',
  sequenceId: 'sequence',
  professionalLineId: 'professionalLine',
  targetProfessionalLineId: 'professionalLine',
  targetLevelId: 'level',
  targetPostId: 'post',
  currentLevelId: 'level',
  currentPositionId: 'position',
  currentPostId: 'post',
  directManagerId: 'employee',
  dottedManagerId: 'employee',
  approvalSubjectOrgId: 'org',
  parentOrgId: 'org',
  targetOrgId: 'org',
  transferToOrgId: 'org',
  newHeadManagerId: 'employee',
  personInChargeId: 'employee',
  hrbpId: 'employee',
  shopOwnerId: 'employee',
  employeeId: 'employee',
  receiverId: 'employee',
  // F-323b（DEC-706）：任职存人员类别字典 ID，日志冻结当时的类别名称
  employmentType: 'employmentType',
};

export function auditReferenceKind(field: string): AuditReferenceKind | undefined {
  return REFERENCE_FIELDS[field];
}

/**
 * DEC-203（补充 DEC-197）：真正没有人员 / 组织归属的配置类对象，持有「日志审计」的查看人均可查看，不按“能否管理该配置”
 * 裁剪（字段权限照常裁剪，第四轮口径）。只有登记在这里的配置对象类型才按此放行；有独立业务权限规则的对象（编制方案、复制任务、组织导入回执、
 * 组织编码预占、审批实例、人员序码重算汇总等）不在此列，按业务规则判断（apps/api/src/audit/visibility.ts）；未登记的一律不可见（fail-closed）。
 */
export const AUDIT_CONFIG_OBJECT_TYPES: ReadonlySet<string> = new Set([
  'tenant',
  'tenant_setting',
  'tenant_user',
  'tenant_membership',
  'audit_retention',
  'employment-activation-run',
  'permission_admin',
  'permission_profile',
  'permission_grant',
  'permission_mou',
  'permission_identity_scope',
  'permission_user_app_scope',
  'permission_scope_policy',
  'permission_scope_app',
  'permission_dynamic_org_grant',
  'license_pool',
  'license_seat',
  'employment_settings',
  'employment_custom_field',
  'transfer_settings',
  'transfer_form',
  'employment_form',
  'employment_type',
  'exit_dictionary',
  'offer_dictionary',
  'onboarding-integration-task-pool',
  'onboarding-welcome-letter',
  'onboarding-handbook',
  'blacklist_rule',
  'exit_handover_item',
  'retirement_rule',
  'retirement_identity_type',
  'personnel-order-settings',
  'org_setting',
  'job_setting',
  'establishment-settings',
  'approval-process',
  'approval-exception-admin',
  'esign-template',
  'esign-scene-settings',
  // F-326：变量与矩阵是租户级配置，没有人员 / 组织归属（设计 §4.5）
  'approval-public-variable',
  'approval-application-variable',
  'approval-matrix',
  'approval-matrix-row',
]);

/**
 * 与业务对象共用对象类型、但实为配置的写入（按动作区分）：合同主数据（合同类型、法人公司、规则、设置）
 * 以合同对象类型写审计，没有所属人员，属于 DEC-203 的配置类日志。
 */
export const AUDIT_CONFIG_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  'TenantBase.EmploymentContract': [
    'contract.types.save',
    'contract.companies.save',
    'contract.rule.save',
    'contract.settings.update',
  ],
};

/** 审计字段路径 → 字段权限编码：取末段；自定义字段两种写法（customFields.<id> 与 custom:<id>）都映射为 custom:<id>。 */
export function auditFieldCode(path: string): string {
  if (path.startsWith('customFields.')) return `custom:${path.slice('customFields.'.length)}`;
  return path.split('.').at(-1) ?? path;
}
