/**
 * 平台开通时下发的标准业务身份（REQ-PLT-001 R2；R1-T17）。原站平台层对租户不可见，这里按租户侧痕迹定：
 * 身份名称与描述取自本租户组织员工应用的可授予身份（docs/02_业务建模/06 §3.3），许可类型按“核心人力用户”（06 §4）。
 * 数据范围一律不在身份里预置（硬规则：默认空），唯一例外是 DEC-121：标准 HR 身份对无组织字段的对象（职务字典、
 * 编制方案）预置“看全部”，开箱效果与原站一致（`11` §17）；有组织字段的对象（职位、组织编制等）仍按管理单元裁剪。
 * 人才标准管理员（DEC-281⑩）同一口径：只对无组织字段的发展建议类型字典预置看全部，其余按管理单元。
 */
import { ONBOARDING_ENTRY_STATUS_FIELDS } from '../onboarding/permission.js';
import { APPROVAL_OBJECTS, APPROVAL_PROCESS_OBJECT } from '../approval/catalog.js';
import {
  SELF_APPLICATION_OBJECTS,
  SELF_APPLICATION_BUTTONS,
  EMPLOYEE_DEFAULT_CREATE,
  EMPLOYEE_DEFAULT_EDIT_FIELDS,
  EMPLOYEE_PAGES,
  EMPLOYEE_DEFAULT_VIEW_FIELDS,
  EMPLOYEE_SELF_SERVICE_BUTTONS,
  EMPLOYEE_SELF_SERVICE_CODE,
} from './employee-self-service.js';
import { INSURANCE_ADJUST_FIELDS, MODULE_OBJECTS, ORG_EMPLOYEE_APP } from '../permission/module-actions.js';
import type { ButtonGrant, ObjectDefinition, ObjectPermission } from '../permission/object-permission.js';
import { EVALUATION_APP, EVALUATION_OBJECTS } from '../evaluation/catalog.js';
import { EVALUATION_FLOW_OBJECTS } from '../evaluation/flow-catalog.js';
import { IDP_APP, IDP_OBJECTS, type IdpObject } from '../idp/catalog.js';
import { PERSONNEL_OBJECT, PERSONNEL_OBJECTS } from '../personnel/catalog.js';
import { NATIVE_REGION_FIELD, PLACE_REGION_FIELD } from '../personnel/fields.js';
import { QUALIFICATION_APP, QUALIFICATION_OBJECTS, QUALIFICATION_PAGES } from '../qualification/catalog.js';
import { SURVEY360_APP, SURVEY360_PROFILES } from '../survey360/catalog.js';
import { TALENT_APP, TALENT_OBJECTS } from '../talent/catalog.js';
import { TALENT_REVIEW_APP, TALENT_REVIEW_OBJECTS, TALENT_REVIEW_SEE_ALL_OBJECTS } from '../talent-review/catalog.js';
import {
  SUCCESSION_APP,
  SUCCESSION_CONFIG_OBJECTS,
  SUCCESSION_OBJECTS,
  type SuccessionObject,
} from '../succession/catalog.js';

/**
 * 编制方案的“看全部”目标（数据源类）：编制方案与组织编制共用对象 OrganizationEstablishment，对象级看全部会连带放开
 * 有组织字段的组织编制。编制方案的读写接口把它作为身份看全部的附加目标（不改变页面 / 数据源编码与其上的策略），
 * DEC-121 只对它预置看全部。
 */
export const ESTABLISHMENT_SCHEME_DATASOURCE = `${MODULE_OBJECTS.establishment.code}.scheme`;

/** DEC-121：标准 HR 身份预置“看全部”的无组织字段对象（对象级）与数据源。 */
export const NO_ORG_FIELD_SEE_ALL = {
  entities: [
    MODULE_OBJECTS.jobLayer.code,
    MODULE_OBJECTS.jobGrade.code,
    MODULE_OBJECTS.jobLevelType.code,
    MODULE_OBJECTS.jobLevel.code,
    MODULE_OBJECTS.jobSequence.code,
    MODULE_OBJECTS.jobProfessionalLine.code,
    MODULE_OBJECTS.jobPost.code,
  ],
  dataSources: [ESTABLISHMENT_SCHEME_DATASOURCE],
} as const;

/**
 * DEC-415：黑名单（R2 BE-8a）没有组织字段，属于组织员工模块，看全部预置给本模块的预置管理员（标准版系统管理员、
 * 人事管理员）；人事专员不是管理员，给它扩大范围须逐次问用户，所以不预置。
 */
const BLACKLIST_SEE_ALL: PresetSeeAllTarget = {
  appCode: ORG_EMPLOYEE_APP,
  targetKind: 'entity',
  targetCode: MODULE_OBJECTS.blacklist.code,
};

/**
 * DEC-415：试用期考核（R2 BE-15b1）是组织员工模块的新对象，看全部同样默认给本模块的预置管理员（标准版系统管理员、
 * 人事管理员）；人事专员不是管理员，不预置。考核有按员工 / 部门的数据范围，看全部只让管理员无需另配范围即可办理。
 */
const ASSESSMENT_SEE_ALL: PresetSeeAllTarget = {
  appCode: ORG_EMPLOYEE_APP,
  targetKind: 'entity',
  targetCode: MODULE_OBJECTS.probationAssessment.code,
};

/** DEC-415：入职域对象给组织员工模块的两类管理员预置对象级看全部。 */
export const BE16_SEE_ALL: readonly PresetSeeAllTarget[] = [
  MODULE_OBJECTS.onboardingCollection,
  MODULE_OBJECTS.onboardingQrCode,
  MODULE_OBJECTS.onboardingPreparation,
  MODULE_OBJECTS.onboardingMaterial,
  MODULE_OBJECTS.onboardingIntegration,
].map(({ code }) => ({ appCode: ORG_EMPLOYEE_APP, targetKind: 'entity', targetCode: code }));

/**
 * DEC-415：人事分析 - 人事看板（R2 BE-12b）是组织员工模块的只读新对象，看全部同样默认给本模块的预置管理员（标准版系统管理员、
 * 人事管理员）；人事专员不是管理员，不预置，其看板按数据范围统计。
 */
const HR_DASHBOARD_SEE_ALL: PresetSeeAllTarget = {
  appCode: ORG_EMPLOYEE_APP,
  targetKind: 'entity',
  targetCode: MODULE_OBJECTS.hrDashboard.code,
};
/** DEC-415：R2 BE-13a 的三个只读看板 / 报表对象同人事看板，看全部给本模块的预置管理员。 */
const ANALYTICS_BE13A_OBJECTS = [
  MODULE_OBJECTS.hrStructure.code,
  MODULE_OBJECTS.hrStructureReport.code,
  MODULE_OBJECTS.contractBoard.code,
];
const ANALYTICS_BE13A_SEE_ALL: readonly PresetSeeAllTarget[] = ANALYTICS_BE13A_OBJECTS.map((targetCode) => ({
  appCode: ORG_EMPLOYEE_APP,
  targetKind: 'entity',
  targetCode,
}));

/** DEC-415：R2 BE-13b 的人员流动分析 / 流动情况报表同人事看板，看全部给本模块的预置管理员。 */
const ANALYTICS_BE13B_OBJECTS = [MODULE_OBJECTS.hrMovement.code, MODULE_OBJECTS.hrMovementReport.code];
const ANALYTICS_BE13B_SEE_ALL: readonly PresetSeeAllTarget[] = ANALYTICS_BE13B_OBJECTS.map((targetCode) => ({
  appCode: ORG_EMPLOYEE_APP,
  targetKind: 'entity',
  targetCode,
}));
/** DEC-415：人事流程看板（R2 BE-13c）同人事看板，看全部默认给本模块的预置管理员。 */
const HR_PROCESS_DASHBOARD_SEE_ALL: PresetSeeAllTarget = {
  appCode: ORG_EMPLOYEE_APP,
  targetKind: 'entity',
  targetCode: MODULE_OBJECTS.hrProcessDashboard.code,
};

/** R2-T08 §9.2、DEC-415：申请单按主体组织控范围，明细没有独立范围。 */
const ORG_ADJUSTMENT_SEE_ALL: PresetSeeAllTarget = {
  appCode: ORG_EMPLOYEE_APP,
  targetKind: 'entity',
  targetCode: MODULE_OBJECTS.orgAdjustment.code,
};

/** F-548 §6、DEC-415：只给两类管理员报表定义的看全部；对象与按钮由租户显式授予（DEC-1032）。 */
const HR_REPORT_DESIGN_SEE_ALL: PresetSeeAllTarget = {
  appCode: ORG_EMPLOYEE_APP,
  targetKind: 'entity',
  targetCode: MODULE_OBJECTS.hrReportDesign.code,
};

/** R2-T09a、DEC-415：职责转交记录按被转交人控范围，看全部给本模块的预置管理员（人事专员不预置）。 */
const DUTY_TRANSFER_SEE_ALL: PresetSeeAllTarget = {
  appCode: ORG_EMPLOYEE_APP,
  targetKind: 'entity',
  targetCode: MODULE_OBJECTS.dutyTransfer.code,
};

/**
 * DEC-767 / DEC-768：看板类对象——人事看板、人事流程看板、员工结构分析、合同情况、人员流动分析。它们统计全租户口径，
 * 只给 HR 专员 / HR 经理 / 标准版系统管理员并预置看全部；人事管理员不含（按管理单元办事，不看全局看板）。
 * 员工结构报表、流动情况报表（明细表）不属看板类，人事管理员仍可查看并按管理单元取数（F-466）。
 */
export const HR_BOARD_OBJECT_CODES: readonly string[] = [
  MODULE_OBJECTS.hrDashboard.code,
  MODULE_OBJECTS.hrProcessDashboard.code,
  MODULE_OBJECTS.hrStructure.code,
  MODULE_OBJECTS.contractBoard.code,
  MODULE_OBJECTS.hrMovement.code,
];
const HR_BOARD_SEE_ALL: readonly PresetSeeAllTarget[] = HR_BOARD_OBJECT_CODES.map((targetCode) => ({
  appCode: ORG_EMPLOYEE_APP,
  targetKind: 'entity',
  targetCode,
}));

/** 身份上预置“看全部”的目标（应用 × 实体 / 数据源）。 */
export interface PresetSeeAllTarget {
  readonly appCode: string;
  readonly targetKind: 'entity' | 'datasource';
  readonly targetCode: string;
}

export interface StandardProfile {
  readonly code: string;
  readonly name: string;
  readonly description: string;
  readonly licenseType: string | null;
  readonly apps: readonly string[];
  readonly objects: readonly ObjectPermission[];
  /** 是否为标准 HR 身份（DEC-121 预置无组织字段对象的看全部）。 */
  readonly hr: boolean;
  /** 其他应用的身份按同一口径预置看全部的无组织字段对象（如人才标准的发展建议类型字典）。 */
  readonly seeAll?: readonly PresetSeeAllTarget[];
  /**
   * 自动持有（DEC-399 / DEC-402③）：全体员工经本人入口的叠加授权器按关系自动适用，不发授权行；不可手工授予、不进
   * 租户管理员的可授权业务身份，管理端只显示“自动适用于全体员工”。目前只有员工身份。
   */
  readonly autoHeld?: boolean;
}

/** 系统配置类对象由“其他设置”管理员能力控制，不进业务身份（permission/authorizer.ts 的 CONFIG_OBJECTS）。 */
const CONFIG_OBJECTS = new Set<string>([
  MODULE_OBJECTS.employmentSettings.code,
  MODULE_OBJECTS.employmentCustomField.code,
  MODULE_OBJECTS.contractSettings.code,
  MODULE_OBJECTS.contractRules.code,
  MODULE_OBJECTS.eSignSettings.code,
]);

/** 只读聚合对象：只授查看（无数据操作、无按钮、字段不可编辑），不能用 full 授增删改。 */
const READ_ONLY_OBJECTS = new Set<string>([
  MODULE_OBJECTS.hrDashboard.code,
  MODULE_OBJECTS.hrProcessDashboard.code,
  ...ANALYTICS_BE13A_OBJECTS,
  ...ANALYTICS_BE13B_OBJECTS,
]);
const grant = (definition: ObjectDefinition) => {
  if (definition.code === MODULE_OBJECTS.eSignRecord.code)
    return {
      ...readOnly(definition),
      buttons: definition.buttons.map((b) => ({ buttonCode: b.code, level: b.level })),
    };
  if (BE16_SEE_ALL.some(({ targetCode }) => targetCode === definition.code)) {
    // R2-T01 §9.2：准备事项和材料随流程生成，HR 发起、办理与催办只需对象更新权。
    const updateOnly =
      definition.code === MODULE_OBJECTS.onboardingPreparation.code ||
      definition.code === MODULE_OBJECTS.onboardingMaterial.code;
    const preset = partial(
      definition,
      updateOnly ? ['update'] : ['create', 'update'],
      definition.buttons.map(({ code }) => code),
    );
    // DEC-1218②：采集与材料的详情读取走对象查看，出厂身份无需通用详情按钮。
    if (
      definition.code === MODULE_OBJECTS.onboardingCollection.code ||
      definition.code === MODULE_OBJECTS.onboardingMaterial.code
    ) {
      return {
        ...preset,
        buttons: preset.buttons.filter((button) => button.buttonCode !== 'detail' || button.level !== 'list_row'),
      };
    }
    return preset;
  }
  return READ_ONLY_OBJECTS.has(definition.code) ? readOnly(definition) : full(definition);
};

/**
 * F-474-7b（DEC-896 U8）：职务职级图谱原站菜单只授系统管理员，所以不进 BUSINESS_OBJECTS（人事管理员、专员、经理
 * 等由它派生的身份都不含），仅由标准版系统管理员单独预置：查看 + 重新生成 / 导出按钮，没有数据操作。
 */
const JOB_GRAPH_PRESET_OBJECTS = new Set<string>([MODULE_OBJECTS.jobGraph.code]);

/**
 * F-474-8c-2a（DEC-896④）：社保档案 / 方案两个新对象只预置给系统管理员与人事管理员（只读），人事专员、经理等
 * 由 BUSINESS_OBJECTS 派生的身份都不含，所以同样不进 BUSINESS_OBJECTS，由这两个身份单独加上。
 */
const SOCIAL_INSURANCE_VIEW_OBJECTS = [MODULE_OBJECTS.socialSecurityProfile, MODULE_OBJECTS.socialInsurancePlan];
const SOCIAL_INSURANCE_PRESET_OBJECTS = new Set<string>(SOCIAL_INSURANCE_VIEW_OBJECTS.map((o) => o.code));

const BUSINESS_OBJECTS: readonly ObjectDefinition[] = [
  ...Object.values(MODULE_OBJECTS).filter(
    (o) =>
      !CONFIG_OBJECTS.has(o.code) &&
      !JOB_GRAPH_PRESET_OBJECTS.has(o.code) &&
      !SOCIAL_INSURANCE_PRESET_OBJECTS.has(o.code),
  ),
  ...APPROVAL_OBJECTS,
  ...PERSONNEL_OBJECTS,
];

/** 全部字段可见、非系统字段可编辑、全部按钮与数据操作。 */
function full(definition: ObjectDefinition): ObjectPermission {
  return {
    objectCode: definition.code,
    dataOperations: { create: true, update: true, delete: true },
    fields: definition.fields.map((f) => ({ fieldCode: f.code, view: true, edit: !f.system })),
    buttons: definition.buttons
      .filter((b) => !Object.values(SELF_APPLICATION_BUTTONS).some((code) => code === b.code))
      .map((b) => ({ buttonCode: b.code, level: b.level })),
  };
}

/** 只读：字段可见，无按钮、无数据操作。 */
function readOnly(definition: ObjectDefinition): ObjectPermission {
  return {
    objectCode: definition.code,
    dataOperations: { create: false, update: false, delete: false },
    fields: definition.fields.map((f) => ({ fieldCode: f.code, view: true, edit: false })),
    buttons: [],
  };
}

/** F-325 / DEC-685①：新工资字段仅默认授予所属模块管理员，不随全字段模板扩给专员或经理。 */
function withoutDailyWage(permission: ObjectPermission): ObjectPermission {
  if (permission.objectCode !== PERSONNEL_OBJECT) return permission;
  return { ...permission, fields: permission.fields.filter((f) => f.fieldCode !== 'dailyWageStandard') };
}

/** F-474-8c-2a：调动社保调整值只给系统管理员与人事管理员，专员 / 经理从全字段模板里去掉。 */
function withoutInsuranceAdjust(permission: ObjectPermission): ObjectPermission {
  if (permission.objectCode !== MODULE_OBJECTS.employmentRecord.code) return permission;
  const adjust: readonly string[] = INSURANCE_ADJUST_FIELDS;
  return { ...permission, fields: permission.fields.filter((f) => !adjust.includes(f.fieldCode)) };
}

/** DEC-1035：省份字段只随系统管理员及人事管理员预置，不随专员或经理的全字段模板授予。 */
function withoutProvinceFields(permission: ObjectPermission): ObjectPermission {
  const isEmployment = permission.objectCode === MODULE_OBJECTS.employmentRecord.code;
  if (!isEmployment && permission.objectCode !== PERSONNEL_OBJECT) return permission;
  const field = isEmployment ? PLACE_REGION_FIELD.code : NATIVE_REGION_FIELD.code;
  return { ...permission, fields: permission.fields.filter((f) => f.fieldCode !== field) };
}

/** DEC-967：经理默认任职查看模板不扩权到新的入职状态字段。 */
function withoutOnboardingStatuses(permission: ObjectPermission): ObjectPermission {
  if (permission.objectCode !== MODULE_OBJECTS.employmentRecord.code) return permission;
  return {
    ...permission,
    fields: permission.fields.filter(({ fieldCode }) => !ONBOARDING_ENTRY_STATUS_FIELDS.includes(fieldCode)),
  };
}

/** 指定数据操作与按钮（按钮编码，含全部级别）；字段全部可见、非系统字段可编辑。 */
function partial(
  definition: ObjectDefinition,
  operations: readonly ('create' | 'update' | 'delete')[],
  buttons: readonly string[],
): ObjectPermission {
  return {
    ...full(definition),
    dataOperations: {
      create: operations.includes('create'),
      update: operations.includes('update'),
      delete: operations.includes('delete'),
    },
    buttons: definition.buttons
      .filter((b) => buttons.includes(b.code))
      .map((b) => ({ buttonCode: b.code, level: b.level })),
  };
}

/**
 * 字段子集（`full` / `readOnly` / `partial` 都是“全部字段可见”，不适用）：只列出 view 的字段，其中 edit 的字段可编辑。
 * 字段不在对象目录里、或系统字段给了 edit，立即抛错（模块加载即失败，不会下发半套身份；开通时 insertObject 还会按目录再校验一次）。
 */
function fieldSubset(
  definition: ObjectDefinition,
  view: readonly string[],
  edit: readonly string[],
  dataOperations: ObjectPermission['dataOperations'],
  buttons: readonly ButtonGrant[] = [],
): ObjectPermission {
  const known = new Map(definition.fields.map((f) => [f.code, f]));
  for (const code of [...view, ...edit]) {
    if (!known.has(code)) throw new Error(`${definition.code} 没有字段 ${code}`);
  }
  for (const code of edit) {
    if (known.get(code)!.system) throw new Error(`${definition.code} 的系统字段 ${code} 不可编辑`);
    if (!view.includes(code)) throw new Error(`${definition.code} 的字段 ${code} 可编辑但不可见`);
  }
  return {
    objectCode: definition.code,
    dataOperations,
    fields: view.map((fieldCode) => ({ fieldCode, view: true, edit: edit.includes(fieldCode) })),
    buttons,
  };
}

const succession = (object: SuccessionObject) => SUCCESSION_OBJECTS[object];
const ALL_WRITES = ['create', 'update', 'delete'] as const;

/**
 * R3-T05 设计 §8.1 的三个标准身份。数据范围一律不预置（硬规则：默认空），由租户管理员按（用户 ×
 * SuccessionAndDevelopment）授予；唯一例外与人才盘点同口径：没有组织字段的规则配置对象按 DEC-121 给继任管理员预置
 * 看全部，否则无人能维护规则。现有标准 HR 身份不自动获得继任权限；许可归属未取证（🟡），与人才标准管理员同口径不占名额。
 */
const SUCCESSION_PROFILES: readonly StandardProfile[] = [
  {
    code: 'standard_succession_admin',
    name: '继任管理员（继任与发展）',
    description: '拥有继任管理的全部功能，可见数据按数据范围控制',
    licenseType: null,
    apps: [SUCCESSION_APP],
    objects: Object.values(SUCCESSION_OBJECTS).map(full),
    hr: false,
    seeAll: SUCCESSION_CONFIG_OBJECTS.map((key) => ({
      appCode: SUCCESSION_APP,
      targetKind: 'entity' as const,
      targetCode: succession(key).code,
    })),
  },
  {
    // HR：继任记录、地图、结果与任务；不含规则配置（HR 读规则正文一律 403，§8.3）；批次终止只给管理员（§2.2 #17）
    code: 'standard_succession_hr',
    name: '继任 HR（继任与发展）',
    description: '维护继任记录与地图，可见数据按数据范围控制',
    licenseType: null,
    apps: [SUCCESSION_APP],
    objects: [
      ...(['record', 'map', 'riskResult', 'healthResult', 'calcRun'] as const).map((key) => full(succession(key))),
      partial(succession('syncBatch'), ALL_WRITES, ['sync', 'retry']),
    ],
    hr: false,
  },
  {
    // 继任侧系统主体（§4.0，succession.system_principal_user_id 指向的服务账号）：同步与计算的目标写入身份
    code: 'standard_succession_runner',
    name: '继任计算主体（继任与发展）',
    description: '继任同步与计算的系统主体身份，可写范围由租户管理员授予',
    licenseType: null,
    apps: [SUCCESSION_APP],
    objects: [
      partial(succession('record'), ALL_WRITES, ['create', 'update', 'delete']),
      partial(succession('riskResult'), ['update'], ['assign']),
      partial(succession('healthResult'), ['update'], ['assign', 'reset']),
      partial(succession('map'), [], ['computeRisk', 'computeHealth', 'computeStats']),
    ],
    hr: false,
  },
];

/**
 * R3-T02 的三个预置身份（Q-T02-02，DEC-331②，规格 23 §14；设计 §1.3）。数据范围一律不预置（硬规则：默认空）：
 * 与继任 / 盘点不同，这里**不**对没有组织字段的字典（层级、等级方案、编码规则；活动类型、周期、通用评分项）预置看全部
 * （评定三个字典的“看全部 + 新建”按 DEC-503 给企业设置层的 system_admin，不在标准身份里），
 * 由租户管理员按（用户 × 应用）授予；原站说明评定管理员授权时人才评定、任职资格两个应用各设管理单元。
 * 各身份的功能明细原站未逐项展开（🟡）。许可归属未取证，与人才标准管理员同口径不占名额。
 * 员工身份的发展通道页面权限见 EMPLOYEE_PROFILE（C1-2b，DEC-399）。
 */
const QUALIFICATION_PROFILES: readonly StandardProfile[] = [
  {
    code: 'standard_qualification_admin',
    name: '任职资格系统管理员（任职资格）',
    description: '拥有任职资格的全部业务功能，可见数据按数据范围控制',
    licenseType: null,
    apps: [QUALIFICATION_APP],
    objects: Object.values(QUALIFICATION_OBJECTS).map(full),
    hr: false,
  },
  {
    // 全部信息，含活动设置 / 基础设置：配置对象 + 流程对象；活动、评价表、发展通道引用类别 / 级别 / 指标 / 标准时被引用
    // 对象须有对象查看权（设计 §5.2，DEC-352），所以在任职资格应用里只读这四个对象（🟡）
    code: 'standard_evaluation_admin',
    name: '评定管理员（人才评定）',
    description: '拥有人才评定的全部信息，含活动设置与基础设置，可见数据按数据范围控制',
    licenseType: null,
    apps: [EVALUATION_APP, QUALIFICATION_APP],
    objects: [
      ...Object.values(EVALUATION_OBJECTS).map(full),
      ...Object.values(EVALUATION_FLOW_OBJECTS).map(full),
      ...(['category', 'level', 'target', 'standard'] as const).map((key) => readOnly(QUALIFICATION_OBJECTS[key])),
    ],
    hr: false,
  },
  {
    // 只含流程对象：评定过程 / 评定记录（不含活动设置与基础设置）
    code: 'standard_evaluation_specialist',
    name: '评定专员（人才评定）',
    description: '维护评定过程与评定记录，可见数据按数据范围控制',
    licenseType: null,
    apps: [EVALUATION_APP],
    objects: Object.values(EVALUATION_FLOW_OBJECTS).map(full),
    hr: false,
  },
];

/**
 * 个人发展计划 IDP 的三个预置身份（F-141，DEC-500；对象目录见 idp/catalog.ts）。原站有 IDP 管理员 / 员工 / 经理三种身份，
 * 但证据只到对象与按钮目录，各身份的功能明细未逐项取证（🟡），所以按最小权限预置：
 * - 管理员：IDP 应用全部对象的全部功能；
 * - 员工：只读计划内容（计划、目标、任务、目标回顾、综述、回顾），没有数据操作和按钮——员工填写目标、回顾靠流程节点
 *   的按钮权限（DEC-296④，不按角色）；
 * - 经理：员工的权限，另可只读关键信息三类对象（带教、职业发展、轮岗）。
 * 数据范围一律不预置（硬规则：默认空；DEC-500 只对字典预置看全部），由租户管理员按（用户 × IDP）授予；不占许可名额。
 */
const IDP_PLAN_CONTENT: readonly IdpObject[] = ['plan', 'goal', 'task', 'goalReview', 'analysis', 'review'];
const IDP_KEY_INFO: readonly IdpObject[] = ['tutorship', 'career', 'workShift'];
const IDP_PROFILES: readonly StandardProfile[] = [
  {
    code: 'standard_idp_admin',
    name: 'IDP管理员（个人发展计划）',
    description: '拥有个人发展计划的全部功能，可见数据按数据范围控制',
    licenseType: null,
    apps: [IDP_APP],
    objects: Object.values(IDP_OBJECTS).map(full),
    hr: false,
  },
  {
    code: 'standard_idp_employee',
    name: 'IDP员工（个人发展计划）',
    description: '查看个人发展计划的内容，可见数据按数据范围控制',
    licenseType: null,
    apps: [IDP_APP],
    objects: IDP_PLAN_CONTENT.map((key) => readOnly(IDP_OBJECTS[key])),
    hr: false,
  },
  {
    code: 'standard_idp_manager',
    name: 'IDP经理（个人发展计划）',
    description: '查看下属的个人发展计划与关键信息，可见数据按数据范围控制',
    licenseType: null,
    apps: [IDP_APP],
    objects: [...IDP_PLAN_CONTENT, ...IDP_KEY_INFO].map((key) => readOnly(IDP_OBJECTS[key])),
    hr: false,
  },
];

const MANAGER_OBJECTS = new Set<string>([
  MODULE_OBJECTS.employee.code,
  MODULE_OBJECTS.employmentRecord.code,
  ...PERSONNEL_OBJECTS.map((o) => o.code),
]);

const CORE_HR = 'core_hr';

/**
 * 预置“员工”自助身份（R3-T02 C1-2b，DEC-399 / DEC-402；契约 §2.1）：原站名称“员工”、描述“自助身份-员工”，授权范围企业员工。
 * 任职对象的字段 / 数据操作 / 三个本人调动按钮是 DEC-205 的出厂默认值（employee-self-service.ts 为唯一来源），租户之后可在
 * 身份管理里调整；任职资格应用只带“员工发展通道”页面权限（页面载体对象 + app_page 按钮），不授予发展通道 / 任职资格标准等业务对象。
 * 不占许可名额；数据范围不预置（硬规则）——员工的范围是叠加授权器给的“本人”，所以 autoHeld、不发授权行。
 */
const EMPLOYEE_PROFILE: StandardProfile = {
  code: EMPLOYEE_SELF_SERVICE_CODE,
  name: '员工',
  description: '自助身份-员工',
  licenseType: null,
  apps: [ORG_EMPLOYEE_APP, QUALIFICATION_APP],
  objects: [
    ...Object.values(SELF_APPLICATION_OBJECTS).map((definition) =>
      fieldSubset(
        definition,
        definition.fields.map((f) => f.code),
        definition.fields.filter((f) => !f.system).map((f) => f.code),
        { create: true, update: true, delete: false },
      ),
    ),
    fieldSubset(
      MODULE_OBJECTS.employmentRecord,
      EMPLOYEE_DEFAULT_VIEW_FIELDS,
      EMPLOYEE_DEFAULT_EDIT_FIELDS,
      { create: EMPLOYEE_DEFAULT_CREATE, update: false, delete: false },
      EMPLOYEE_SELF_SERVICE_BUTTONS,
    ),
    fieldSubset(
      QUALIFICATION_PAGES,
      [],
      [],
      { create: false, update: false, delete: false },
      EMPLOYEE_PAGES.map((buttonCode) => ({ buttonCode, level: 'app_page' as const })),
    ),
  ],
  hr: false,
  autoHeld: true,
};

export const STANDARD_PROFILES: readonly StandardProfile[] = [
  {
    code: 'standard_org_system_admin',
    name: '标准版系统管理员（组织员工）',
    description: '拥有组织员工的所有业务功能的权限',
    licenseType: CORE_HR,
    apps: [ORG_EMPLOYEE_APP],
    objects: [
      ...BUSINESS_OBJECTS.filter((o) => o.code !== MODULE_OBJECTS.hrReportDesign.code).map(grant),
      ...SOCIAL_INSURANCE_VIEW_OBJECTS.map(readOnly),
      fieldSubset(MODULE_OBJECTS.jobGraph, [], [], { create: false, update: false, delete: false }, [
        { buttonCode: 'rebuild', level: 'list' },
        { buttonCode: 'export', level: 'list' },
      ]),
    ],
    hr: true,
    seeAll: [
      BLACKLIST_SEE_ALL,
      ASSESSMENT_SEE_ALL,
      ...BE16_SEE_ALL,
      HR_DASHBOARD_SEE_ALL,
      HR_PROCESS_DASHBOARD_SEE_ALL,
      ...ANALYTICS_BE13A_SEE_ALL,
      ...ANALYTICS_BE13B_SEE_ALL,
      ORG_ADJUSTMENT_SEE_ALL,
      DUTY_TRANSFER_SEE_ALL,
      HR_REPORT_DESIGN_SEE_ALL,
    ],
  },
  {
    code: 'standard_hr_admin',
    name: '人事管理员（组织员工）',
    description: '人事管理员',
    licenseType: CORE_HR,
    apps: [ORG_EMPLOYEE_APP],
    // DEC-767：看板类对象与看板类看全部归 HR 专员 / HR 经理；员工结构报表、流动情况报表保留查看，不预置看全部，
    // 取数按管理单元（F-466）。
    objects: [
      ...BUSINESS_OBJECTS.filter(
        (o) => !HR_BOARD_OBJECT_CODES.includes(o.code) && o.code !== MODULE_OBJECTS.hrReportDesign.code,
      ).map(grant),
      ...SOCIAL_INSURANCE_VIEW_OBJECTS.map(readOnly),
    ],
    hr: true,
    seeAll: [
      BLACKLIST_SEE_ALL,
      ASSESSMENT_SEE_ALL,
      ...BE16_SEE_ALL,
      ORG_ADJUSTMENT_SEE_ALL,
      DUTY_TRANSFER_SEE_ALL,
      HR_REPORT_DESIGN_SEE_ALL,
    ],
  },
  {
    // 原站描述“相比人事管理员……除去了设置菜单”：不含流程配置对象
    code: 'standard_hr_specialist',
    name: '人事专员（组织员工）',
    description: '相比人事管理员除去了设置菜单',
    licenseType: CORE_HR,
    apps: [ORG_EMPLOYEE_APP],
    // DEC-415（BE-12a）、R2-T08 §9.2：花名册与组织调整仅给两预置管理员，专员不自动扩权。
    // F-323：人员类别在“设置”菜单下，专员不含。
    objects: BUSINESS_OBJECTS.filter(
      (o) =>
        ![
          APPROVAL_PROCESS_OBJECT,
          MODULE_OBJECTS.hrRoster.code,
          MODULE_OBJECTS.hrReportDesign.code,
          MODULE_OBJECTS.employmentType.code,
          MODULE_OBJECTS.orgAdjustment.code,
          MODULE_OBJECTS.orgAdjustmentDetail.code,
        ].includes(o.code),
    ).map((o) => withoutProvinceFields(withoutInsuranceAdjust(withoutDailyWage(grant(o))))),
    hr: true,
  },
  // DEC-767：看板专用身份，只带五个看板类对象（只读）并预置看全部，不含名册、任职等其它能力；数据范围仍不预置其它对象。
  {
    code: 'standard_hr_dashboard_specialist',
    name: 'HR专员（人事看板）',
    description: '查看人事看板、人事流程看板、员工结构分析、合同情况、人员流动分析（全租户口径）',
    licenseType: CORE_HR,
    apps: [ORG_EMPLOYEE_APP],
    objects: BUSINESS_OBJECTS.filter((o) => HR_BOARD_OBJECT_CODES.includes(o.code)).map(grant),
    hr: false,
    seeAll: HR_BOARD_SEE_ALL,
  },
  {
    code: 'standard_hr_dashboard_manager',
    name: 'HR经理（人事看板）',
    description: '查看人事看板、人事流程看板、员工结构分析、合同情况、人员流动分析（全租户口径）',
    licenseType: CORE_HR,
    apps: [ORG_EMPLOYEE_APP],
    objects: BUSINESS_OBJECTS.filter((o) => HR_BOARD_OBJECT_CODES.includes(o.code)).map(grant),
    hr: false,
    seeAll: HR_BOARD_SEE_ALL,
  },
  {
    // DEC-281⑨⑩（`23` §7 ③）：原站预置身份，拥有人才标准全部功能，可见数据按管理单元控制——不预置看全部，
    // 数据范围仍默认空，授予时为用户 × TalentCenter 选管理单元（DEC-043）。唯一例外是没有组织字段的发展建议类型字典，
    // 按 DEC-121 同口径预置看全部，否则管理员无法维护下拉选项。
    // DEC-294④（`23` §8 ④）：不占许可名额（原站许可项里没有人才标准，按计费规则推断）。
    code: 'standard_talent_admin',
    name: '人才标准管理员（人才标准）',
    description: '拥有人才标准的全部功能，可见数据按管理单元控制',
    licenseType: null,
    apps: [TALENT_APP],
    objects: Object.values(TALENT_OBJECTS).map(full),
    hr: false,
    seeAll: [{ appCode: TALENT_APP, targetKind: 'entity', targetCode: TALENT_OBJECTS.descriptionType.code }],
  },
  {
    // R3-T04 设计 §6.1（C-06）：盘点管理员，拥有人才盘点全部功能，可见数据按（用户 × TalentReview）的范围控制，
    // 范围外不预置看全部；设置类对象（准备度等，DEC-121）与盘点模板（DEC-415）预置看全部，否则管理员开箱无法维护字典 / 模板。
    // 许可归属未取证（🟡），与人才标准管理员同口径不占名额。
    code: 'standard_talent_review_admin',
    name: '盘点管理员（人才盘点）',
    description: '拥有人才盘点的全部功能，可见数据按数据范围控制',
    licenseType: null,
    apps: [TALENT_REVIEW_APP],
    objects: Object.values(TALENT_REVIEW_OBJECTS).map(full),
    hr: false,
    seeAll: TALENT_REVIEW_SEE_ALL_OBJECTS.map((key) => ({
      appCode: TALENT_REVIEW_APP,
      targetKind: 'entity' as const,
      targetCode: TALENT_REVIEW_OBJECTS[key].code,
    })),
  },
  ...SUCCESSION_PROFILES,
  ...QUALIFICATION_PROFILES,
  ...IDP_PROFILES,
  {
    // 经理自助须显式授权（C-003 复核，06 §8）；数据范围由汇报关系规则给出，不预置看全部
    code: 'standard_manager',
    name: '经理身份（组织员工）',
    description: '经理若要查看并使用组织人事产品的经理自助端功能，须对此身份配置相应权限',
    licenseType: null,
    apps: [ORG_EMPLOYEE_APP],
    objects: BUSINESS_OBJECTS.filter((o) => MANAGER_OBJECTS.has(o.code)).map((o) =>
      withoutProvinceFields(withoutOnboardingStatuses(withoutInsuranceAdjust(withoutDailyWage(readOnly(o))))),
    ),
    hr: false,
  },
  // DEC-280①②：三类内置 360 身份，由企业管理员在“用户授权”里授予；不消耗许可，数据范围不预置
  ...SURVEY360_PROFILES.map((p) => ({ ...p, licenseType: null, apps: [SURVEY360_APP], hr: false })),
  EMPLOYEE_PROFILE,
];

/** 开通时授予首位租户管理员的业务身份，使其能查看与配置出厂流程等业务对象（占一个核心人力名额）。 */
export const FIRST_ADMIN_PROFILE = 'standard_org_system_admin';

/** 标准身份开通时预置“看全部”的全部目标：标准 HR 身份的 DEC-121 无组织字段对象，加上身份自己登记的目标。 */
export function presetSeeAllTargets(profile: StandardProfile): PresetSeeAllTarget[] {
  const hr: PresetSeeAllTarget[] = profile.hr
    ? [
        ...NO_ORG_FIELD_SEE_ALL.entities.map((code) => ({
          appCode: ORG_EMPLOYEE_APP,
          targetKind: 'entity' as const,
          targetCode: code,
        })),
        ...NO_ORG_FIELD_SEE_ALL.dataSources.map((code) => ({
          appCode: ORG_EMPLOYEE_APP,
          targetKind: 'datasource' as const,
          targetCode: code,
        })),
      ]
    : [];
  return [...hr, ...(profile.seeAll ?? [])];
}
