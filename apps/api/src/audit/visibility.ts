import { CapacityAuditFields, capacityAuditChanges, visibleCapacityParts } from './establishment-capacity.js';
import { approvalContentFields, approvalPublicVariableFields } from './controlled-fields.js';
import { NestedAuditFields, type NestedChildren, visibleNested, visibleNestedChanges } from './nested-fields.js';
/**
 * DEC-197 / DEC-203（PR #75 第二、三轮）：审计查询按查看人**当前**的数据范围与字段权限裁剪，不设全量读取特权。
 * 「日志审计」能力只决定能不能进入查询；每条日志能否返回，按它的对象类型复用**该业务对象自己的查看规则**：
 * - 每种写入审计的对象类型都在下方逐个登记（RULES / 配置对象），未登记的对象类型一律不返回（fail-closed）；
 * - 业务对象先要有该对象的查看权限（与业务接口 objectContext 同一 object.view），再按业务列表 / 详情的同一 SQL 谓词
 *   判断范围：任职 DEC-177、人员与合同按所属人员、组织 / 编制 / 职位按所属组织、全局职务体系对象与编制方案只认
 *   看全部或“使用用户（创建人）”、人才标准对象（R3-T01，DEC-281⑨）按所属管理单元（字典只认看全部或创建人）、编制复制任务 / 通知 / 占编按其业务规则、组织编码预占只认看全部、审批实例按
 *   审批管理员按钮与任职 / 合同范围；
 * - 需要归属的对象推导不出所属人员 / 组织时不返回（第三轮 P1-1：“推导失败”不等于“无归属”）；
 * - “使用用户”维度按保留的创建人元数据（DEC-198，audit_object_creators）或模块真实的创建人列判断（第三轮 P2-1）；
 * - 真正的配置对象（DEC-203）持日志审计即可见，但字段权限照常裁剪（第四轮 N1：按配置对象或动作映射的权限对象）；
 * - 人员派生的汇总计数（序码重算的变化人数）按可见的逐人日志重新计数（第四轮 N4）；审批日志只展示流程字段；
 * - 跨人员 / 组织的任务日志按逐行归属判断（第三轮 P1-2）：至少一行可见才返回，汇总与错误报告只按可见行计算。
 * 行级判断全部在 SQL 里、分页之前完成；字段按该对象当前查看字段裁剪，至少一个可见字段变化的日志才返回。
 */
import {
  AUTHORIZATION_TABLES,
  onboardingAddSchemes,
  onboardingPublicCodes,
  sql,
  type Tx,
  withTenant,
} from '@italent/db';
import {
  APPROVAL_INSTANCE_OBJECT,
  AUDIT_CONFIG_ACTIONS,
  AUDIT_CONFIG_OBJECT_TYPES,
  auditFieldCode,
  type AuditFieldChange,
  CONTRACT_OBJECT,
  ESTABLISHMENT_SCHEME_DATASOURCE,
  EVALUATION_AUDIT_ACTIONS,
  EVALUATION_FLOW_OBJECTS,
  EVALUATION_OBJECTS,
  EVALUATION_ORG_OBJECTS,
  HR_MOVEMENT_REPORT_OBJECT,
  HR_STRUCTURE_REPORT_OBJECT,
  IDP_OBJECTS,
  linkedViewable,
  OFFER_OBJECT,
  MODULE_OBJECTS,
  PERSONNEL_OBJECT,
  PERSONNEL_REQUEST_OBJECT,
  QUALIFICATION_AUDIT_ACTIONS,
  QUALIFICATION_OBJECTS,
  QUALIFICATION_ORG_AUDITED,
  SUBSETS,
  survey360,
  TALENT_OBJECTS,
  SUCCESSION_OBJECTS,
  type SuccessionObject,
  TALENT_REVIEW_CONFIG_OBJECTS,
  TALENT_REVIEW_ORG_OBJECTS,
  TALENT_REVIEW_OBJECTS,
  PART_TIME_AUDIT_OBJECTS,
  PROBATION_ASSESSMENT_OBJECT,
  DUTY_TRANSFER_OBJECT,
  INSURANCE_ADJUST_FIELDS,
  tenantLocalDate,
} from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import type { TenantRouteDeps } from '../routes.js';
import type { TenantContext } from '../tenant-context.js';
import { adminScope } from '../modules/approval/access.js';
import { employmentCreator } from '../modules/employment/context.js';
import { partTimeRecordCreator, partTimeRequestCreator } from '../modules/employment/part-time/creator-sql.js';
import { INTENTION_AUDIT_TYPE, intentionCreator } from '../modules/employment/retirement-intention-store.js';
import { employmentVisibilitySql } from '../modules/employment/visibility.js';
import { ADD_SCHEMES_FIELDS, QR_OBJECT } from '../modules/onboarding/codes-access.js';
import { codeAccess } from '../modules/onboarding/codes-scope.js';
import { LEGAL_ENTITY_AUDIT_TYPE, maySetLegalEntity } from '../modules/org/legal-entity.js';
import { visibleRoots } from '../modules/onboarding/collection-config-scope.js';
import { SCHEME_FIELDS, SCHEME_SCOPE, SCHEME_SETTINGS } from '../modules/onboarding/integration-schemes-access.js';
import { PLAN_OBJECT, planVisibleForPlanSql } from '../modules/onboarding/integration-views-access.js';
import {
  getModuleViewableFields,
  type ModuleScope,
  resolveModuleScope,
  scopeSql,
} from '../modules/permission/module-access.js';
import { JOB_OBJECT_CODES } from '../modules/permission/module-route-access.js';
import { creatorSql } from '../modules/permission/scope-audit.js';
import { survey360AuditScope } from '../modules/survey360/access.js';
import { OPEN_READ } from '../modules/qualification/access.js';
import { type SourceRedactor } from './qualification-sources.js';
import { auditRedactors } from './source-registry.js';
import {
  INTEGRATION_PLAN_AUDIT_TYPE,
  IntegrationFormAuditFields,
  integrationAuditFieldScope,
  integrationFormVisibleSql,
} from './integration-form.js';
import { survey360PersonAuditFields } from './survey360-person.js';
import { IDP_AUDIT_ACTIONS, IDP_ORG_OBJECTS, IDP_PERSON_OBJECTS } from '../modules/idp/access.js';
import { KEY_INFO, keyInfoScopeSql, keyInfoSnapshot, type KeyInfoSpec } from '../modules/idp/key-info-scope.js';
import {
  isDictionary as isTalentDictionary,
  TALENT_AUDIT_ACTIONS,
  type TalentObject,
} from '../modules/talent/access.js';
import { MODEL_IMAGE_AUDIT_TYPE } from '../modules/talent/model-image-service.js';
import { TALENT_REVIEW_AUDIT_ACTIONS } from '../modules/talent-review/access.js';
import { SUCCESSION_AUDIT_ACTIONS } from '../modules/succession/access.js';
import { SUCCESSION_AUDIT, type SuccessionAuditSpec } from '../modules/succession/audit-scope.js';
import {
  ExactAuditFields,
  resolveLinkageAudit,
  transferEmployee,
  TRANSFER_LINKAGE,
  INSURANCE_ARCHIVE_AUDIT_TYPE,
  type LinkageAudit,
} from './transfer-linkage.js';

/**
 * 一条日志（或任务的一行）在规则里可用的列：对象编号（text）、所属人员 / 组织（uuid）、写入后的值（jsonb）、
 * 命令编号；任务日志另有执行人（actor），作为“使用用户”维度的回退创建人（第四轮 N2）。
 */
interface Row {
  readonly objectId: SQL;
  readonly employee: SQL;
  readonly org: SQL;
  readonly before: SQL;
  readonly after: SQL;
  readonly commandId: SQL;
  readonly actor: SQL | null;
}

interface Viewer {
  readonly tenantId: string;
  readonly userId: string;
}

interface Rule {
  readonly types: readonly string[];
  /** 权限对象：查看权限、数据范围与字段权限都按它解析。 */
  readonly objectCode: string;
  /** 某些敏感变更还须通过业务入口的动作授权。 */
  readonly authorize?: (deps: Deps, ctx: TenantContext) => Promise<boolean>;
  /** 同一对象下需要单独授“看全部”的数据集（编制方案，DEC-121）。 */
  readonly view?: string;
  /**
   * 固定的可见字段（不按字段权限解析）：审批实例日志只展示流程字段白名单（白名单以外的键——例如将来写入的业务
   * 快照——一律不展示，第四轮口径“整条展示不等于业务字段值免裁剪”）；序码重算汇总只展示运行元数据与重新计数的条数。
   */
  readonly fixedFields?: readonly string[];
  readonly visible: (scope: ModuleScope, row: Row, viewer: Viewer, resolved: RuleInputs) => SQL;
  /** 规则需要的额外谓词（如审批管理员范围，对 approval_instances 别名 i）；返回 null 表示没有权限。 */
  readonly resolve?: (deps: Deps, ctx: TenantContext) => Promise<SQL | RowRoots | null>;
  /** 按查阅者当前权限动态决定可见的快照字段（优先于固定字段与对象查看字段），例如随关联对象的审计可见权增减的字段。 */
  readonly dynamicFields?: (
    deps: Deps,
    ctx: TenantContext,
    objectFields: ReadonlySet<string> | undefined,
  ) => Promise<ReadonlySet<string>>;
  /**
   * 带 resolve 的规则同样先要 objectCode 的查看权，再按该对象的查看字段裁剪（R3-T03 第 3 轮 R2-P2-4：360 日志按
   * 真实对象判定）；不设时保持原样（审批实例等只按 resolve 与固定字段）。
   */
  readonly objectPermission?: boolean;
  /** 不是对象字段的协议键（删除 / 移除标记、活动授权名单等），随对象字段一起展示。 */
  readonly protocol?: readonly string[];
  /**
   * 逐行脱敏（DEC-340③ / DEC-355② 答卷日志）：脱敏行去掉 hidden 字段，按动作再去掉 byAction 的字段；列表与详情不展示
   * 命令 ID、请求来源与对象编号，按这些条件筛选也查不到（AuditViewer.withheld）。fullResolve 返回查看人能看完整版
   * 的活动编号子查询（null = 全部脱敏）。数据库里的快照照常保存。answers 是逐份答案（DEC-358②）：与身份脱敏分别判断，
   * resolve 返回查看人能看答案的活动编号子查询，其他行去掉 fields（展示与字段筛选都去掉）。
   */
  readonly desensitize?: {
    readonly hidden: readonly string[];
    readonly byAction?: Readonly<Record<string, readonly string[]>>;
    readonly fullResolve?: (deps: Deps, ctx: TenantContext) => Promise<SQL | null>;
    readonly answers?: {
      readonly fields: readonly string[];
      readonly resolve: (deps: Deps, ctx: TenantContext) => Promise<SQL | null>;
    };
  };
}

type Deps = TenantRouteDeps;

/**
 * 带行内组织的规则：extra 判定对象当前所在的组织，roots 把任意“组织根”子查询套进同一范围判定，
 * 供按日志前后快照里的组织逐个复核。
 */
interface RowRoots {
  readonly extra: SQL;
  readonly roots: (roots: SQL) => SQL;
}

/** 规则解析出的附加输入：额外谓词（审批管理员范围）、行内组织判定与该权限对象的查看字段。 */
interface RuleInputs {
  readonly extra: SQL | null;
  readonly roots?: (roots: SQL) => SQL;
  readonly objectFields: ReadonlySet<string> | undefined;
}

const ORG = MODULE_OBJECTS.organization.code;
const ESTABLISHMENT = MODULE_OBJECTS.establishment.code;
const EMPLOYMENT = MODULE_OBJECTS.employmentRecord.code;
const GLOBAL_JOB_KINDS = [
  'layers',
  'grades',
  'level-types',
  'levels',
  'sequences',
  'professional-lines',
  'posts',
] as const;

const uuidOf = (text: SQL) => sql`(CASE WHEN audit_is_uuid(${text}) THEN (${text})::uuid END)`;
/**
 * 需要归属的对象：看全部照常可见；归属为空（推导失败、格式失败的导入行）时只能按“使用用户”维度判断——
 * 数据变更日志的创建人取对象本身（推导失败的对象查不到创建人，仍不可见），任务行回退为执行人（第四轮 N2）。
 */
const anchored = (scope: ModuleScope, anchor: SQL, predicate: SQL, creator?: SQL) => {
  if (scope.all) return sql`true`;
  const byCreator = creator ? scopeSql(scope, { creator }) : sql`false`;
  return sql`((${anchor} IS NOT NULL AND ${predicate}) OR (${anchor} IS NULL AND ${byCreator}))`;
};
const seeAllOnly = (scope: ModuleScope) => (scope.all ? sql`true` : sql`false`);
/**
 * “使用用户”维度的创建人（第四轮 N2）：数据变更日志按对象的创建人；任务行先按行里的业务对象编号取创建人，
 * 没有对象（冲突、格式失败的行）或对象没有创建人记录时，回退为任务的执行人——本人执行的任务对本人可见。
 */
const ownedBy = (row: Row, creator: SQL) =>
  row.actor
    ? sql`(CASE WHEN ${row.objectId} = '' THEN ${row.actor} ELSE COALESCE(${creator}, ${row.actor}) END)`
    : creator;
/** 职务体系的逐行回执以“命令:行号”为对象编号，回执里的 objectId 才是职务对象。 */
const jobObject = (row: Row) => sql`COALESCE(NULLIF(${row.after}->>'objectId', ''), ${row.objectId})`;

function personRule(types: readonly string[], objectCode: string, creator: (row: Row, viewer: Viewer) => SQL): Rule {
  return {
    types,
    objectCode,
    visible: (scope, row, viewer) => {
      const owner = ownedBy(row, creator(row, viewer));
      return anchored(scope, row.employee, scopeSql(scope, { person: row.employee, creator: owner }), owner);
    },
  };
}

/**
 * BE-7 兼职记录 / 兼职申请（R2-T05 §7.4）：写入时显式归属员工 + 兼职部门（0058 不改）。DEC-177 两项（记录部门 ∪ 员工
 * 当前主职部门）对 row.org 与改部门前的旧部门（before.departmentId，平铺或在 fields 下）各判一次——改部门那条日志对旧部门
 * 的 HR 同样可见，之后只在新部门的日志不可见；创建人按兼职口径（creator-sql.ts）。
 */
function partTimeRule(type: string, creator: (tenantId: string, objectId: SQL) => SQL): Rule {
  return {
    types: [type],
    objectCode: EMPLOYMENT,
    visible: (scope, row, viewer) => {
      const owner = ownedBy(row, creator(viewer.tenantId, uuidOf(row.objectId)));
      const before = sql`COALESCE(${uuidOf(sql`${row.before}->>'departmentId'`)},
        ${uuidOf(sql`${row.before}->'fields'->>'departmentId'`)})`;
      const visible = (department: SQL) =>
        employmentVisibilitySql(scope, { employee: row.employee, department, creator: owner });
      return anchored(scope, row.employee, sql`(${visible(row.org)} OR ${visible(before)})`, owner);
    },
  };
}

function orgRule(types: readonly string[], objectCode: string, creator: (row: Row, viewer: Viewer) => SQL): Rule {
  return {
    types,
    objectCode,
    visible: (scope, row, viewer) => {
      const owner = ownedBy(row, creator(row, viewer));
      return anchored(scope, row.org, scopeSql(scope, { org: row.org, creator: owner }), owner);
    },
  };
}

/** 配置对象的审计查看规则：按所属组织裁剪的对象用 orgRule，其余按字典（看全部或创建人）。 */
function appConfigRules<K extends string>(
  objects: Readonly<Record<K, { readonly code: string }>>,
  actions: Readonly<Record<K, string>>,
  orgObjects: readonly K[],
): Rule[] {
  return (Object.keys(objects) as K[]).map((object): Rule => {
    const code = objects[object].code;
    const creator = (row: Row, viewer: Viewer) =>
      creatorSql(viewer.tenantId, row.objectId, `${actions[object]}.create`, code);
    if (orgObjects.includes(object)) return orgRule([code], code, creator);
    return {
      types: [code],
      objectCode: code,
      visible: (scope, row, viewer) => scopeSql(scope, { creator: ownedBy(row, creator(row, viewer)) }),
    };
  });
}

/**
 * R3-T02 任职资格（设计 §8）：DEC-352 只放开查看的对象（类别、级别、指标、指标等级描述、编码规则、标准、发展通道）
 * 的日志与业务同口径——有日志审计与该对象的查看权即可见，不按管理单元 / 创建人裁剪（字段与带出值照常按查看人当前
 * 权限裁剪）；其余（分类、指标类型按所属组织，层级、等级方案按字典）仍按 appConfigRules。
 */
function qualificationRules(): Rule[] {
  const keys = Object.keys(QUALIFICATION_OBJECTS) as (keyof typeof QUALIFICATION_OBJECTS)[];
  const rest = Object.fromEntries(
    keys.filter((key) => !OPEN_READ.has(key)).map((key) => [key, QUALIFICATION_OBJECTS[key]]),
  );
  const open = keys
    .filter((key) => OPEN_READ.has(key))
    .map((key): Rule => {
      const code = QUALIFICATION_OBJECTS[key].code;
      return { types: [code], objectCode: code, visible: () => sql`true` };
    });
  return [
    ...appConfigRules(rest as typeof QUALIFICATION_OBJECTS, QUALIFICATION_AUDIT_ACTIONS, QUALIFICATION_ORG_AUDITED),
    ...open,
  ];
}

/**
 * 人才评定流程对象（员工评定数据及下级）的审计查看谓词：设计 §5.1 activityPersonRule（活动谓词 ∧ 人员范围），
 * 规则体随评定数据表由 C2-1a 注入。P0 契约先登记对象类型与这个注入位，C2 不再改本文件。
 */
export type EvaluationFlowAuditRule = (scope: ModuleScope, row: AuditRuleRow, viewer: AuditRuleViewer) => SQL;
export type AuditRuleRow = Row;
export type AuditRuleViewer = Viewer;

let evaluationFlowRule: EvaluationFlowAuditRule | null = null;

/** 注入（或以 null 撤销）流程对象的审计查看谓词；未注入时这些日志一律不返回（fail-closed），看全部也不例外。 */
export function registerEvaluationFlowAuditRule(rule: EvaluationFlowAuditRule | null): void {
  evaluationFlowRule = rule;
}

function evaluationFlowRules(): Rule[] {
  return Object.values(EVALUATION_FLOW_OBJECTS).map(({ code }): Rule => ({
    types: [code],
    objectCode: code,
    visible: (scope, row, viewer) => (evaluationFlowRule ? evaluationFlowRule(scope, row, viewer) : sql`false`),
  }));
}

/** DEC-197：业务编号解析到当前员工范围；创建人仍取调动业务，不取联动日志执行人。 */
function transferBusinessRule(type: string): Rule {
  const person = personRule([type], EMPLOYMENT, (row, viewer) =>
    employmentCreator(viewer.tenantId, sql`lower(${row.objectId})`, true),
  );
  return {
    ...person,
    visible: (scope, row, viewer, inputs) => {
      const employee = transferEmployee(viewer.tenantId, row.objectId);
      return sql`(${employee} IS NOT NULL AND ${person.visible(scope, { ...row, employee }, viewer, inputs)})`;
    },
  };
}
const transferLinkageRule = () => transferBusinessRule(TRANSFER_LINKAGE);

/**
 * F-474-8c-2c 社保档案追加审计：对象是调动业务（对象编号 = 业务编号），范围同联动审计；三个调整字段是任职对象字段，
 * 逐字段按字段权披露，三项都不可见时整条隐藏；协议键随字段展示。不新增授权对象（DEC-896④）。
 */
function insuranceArchiveRule(): Rule {
  const base = transferBusinessRule(INSURANCE_ARCHIVE_AUDIT_TYPE);
  return {
    ...base,
    protocol: ['versionNo', 'effectiveDate', 'plannedEffectiveDate', 'source'],
    visible: (scope, row, viewer, inputs) => {
      const fields = inputs.objectFields;
      const anyAdjust = !fields || INSURANCE_ADJUST_FIELDS.some((code) => fields.has(code));
      return anyAdjust ? base.visible(scope, row, viewer, inputs) : sql`false`;
    },
  };
}

/**
 * R3-T05 继任（设计 §8.4）：规则种类与对象自己的谓词登记在 modules/succession/audit-scope.ts，这里只套用通用谓词，
 * 后续 PR 不再改本文件。org 按写入时的所属组织（“使用用户”按保留的创建元数据，DEC-198）；seeAll 只认看全部；
 * rows 由任务对象提供逐行归属谓词，未提供时不返回。
 */
function successionRules(): Rule[] {
  return (Object.entries(SUCCESSION_AUDIT) as [SuccessionObject, SuccessionAuditSpec][]).map(([object, spec]) => {
    const code = SUCCESSION_OBJECTS[object].code;
    if (spec.kind === 'seeAll') return { types: [code], objectCode: code, visible: (scope) => seeAllOnly(scope) };
    if (spec.kind === 'rows') {
      const rows = spec.visible;
      return {
        types: [code],
        objectCode: code,
        visible: (scope, row, viewer) => rows?.(scope, row, viewer) ?? sql`false`,
      };
    }
    const base = orgRule([code], code, (row, viewer) =>
      creatorSql(viewer.tenantId, row.objectId, `${SUCCESSION_AUDIT_ACTIONS[object]}.create`, code),
    );
    const restrict = spec.restrict;
    if (!restrict) return base;
    return {
      ...base,
      visible: (scope, row, viewer, inputs) =>
        sql`(${base.visible(scope, row, viewer, inputs)} AND ${restrict(row, viewer)})`,
    };
  });
}

/** 审批日志的流程字段白名单（状态、节点、任务、审批人、意见等）；不含被隐藏字段清单等其他键。 */
export const APPROVAL_FLOW_FIELDS = [
  'status',
  'currentNodeKey',
  'returnedFromNodeKey',
  'round',
  'historyFromSeq',
  'revision',
  'versionId',
  'taskId',
  'taskStatus',
  'assigneeUserId',
  'candidateUserId',
  'mergedCandidateUserIds',
  'newTaskId',
  'newTaskIds',
  'newTaskStatus',
  'signers',
  'nodeKey',
  'recipients',
  'ccUserIds',
  'comment',
  'reason',
  'adminSelfTransfer',
  'isExceptionAdmin',
  'instanceId',
  'parentTaskId',
  'activationId',
  'origin',
];

/**
 * R3-T03：360 日志按真实对象判定（第 3 轮 R2-P2-4）——先要该 360 对象的查看权，再按该对象的查看字段裁剪；可见条件
 * 与接口同一判定（survey360/access.ts）：活动按活动可见；评价对象 / 评价关系 / 确认单按评价关系对象、答卷按答卷
 * 对象，且活动可见、精细化权限生效时一律不可见；答卷类日志同此可见，只展示脱敏版本（DEC-340③）；待办按评价关系对象、
 * 报告生成与转发按结果对象，同评价关系的可见条件；人员按人员对象（精细化生效时不可见）；同步冲突另须同步按钮与员工
 * 信息查看权、冲突员工在查看人当前员工范围内（第 4 轮 R3-P2-2），只展示冲突协议字段；评价角色 / 设置、套卷有对象
 * 查看权即可见。活动内对象的写入一律在 after 里带 activityId，同步冲突的 after 带 employeeId。
 */
const S360 = survey360.SURVEY360_OBJECTS;
const OBJECT_FIELDS = new Map<string, string[]>(
  Object.values(S360).map((object) => [object.code, object.fields.map((field) => field.code)]),
);

/**
 * DEC-340③：答卷日志（保存、提交、屏蔽、恢复、清除、替换套卷清空）默认只给脱敏版本：去掉评价关系 ID；不展示命令 ID、
 * 作答请求的来源（IP、终端、来源页、TraceID）与答卷编号——管理员可凭自己的命令 ID 或匿名卡片编号把答卷对到具名评价
 * 关系（第 3 轮 P2-2）；清除是对具名评价关系做的，清除事件再去掉答案与评语。链接 / 待办作答的操作人本就记为“系统”。
 * DEC-355②（批准例外）：持“全部活动”且在该活动里不兼任被评价人 / 评价者的人看完整版（answerFull）。
 * DEC-358②（第 4 轮审查 P2-1）：逐份答案（逐题选项 / 文本、发展建议）另按卡片资格判断（answerCards）——其他活动管理员
 * 与兼任者在任何答卷日志里都看不到答案，活动创建者不兼任时看得到答案、身份仍脱敏。
 */
const SURVEY360_SHEET_DESENSITIZE = {
  hidden: ['relationId'],
  byAction: { 'survey360.sheet.clear': ['answers', 'suggestion'] },
  fullResolve: survey360AuditScope('answerFull'),
  answers: { fields: ['answers', 'suggestion'], resolve: survey360AuditScope('answerCards') },
} as const;
const inVisibleActivity: Rule['visible'] = (_scope, row, _viewer, { extra }) =>
  extra ? sql`COALESCE(${row.after}->>'activityId', '') IN (${extra})` : sql`false`;
const byResolve: Rule['visible'] = (_scope, _row, _viewer, { extra }) => extra ?? sql`false`;
const byConflictEmployee: Rule['visible'] = (_scope, row, _viewer, { extra }) =>
  extra ? sql`COALESCE(${row.after}->>'employeeId', '') IN (${extra})` : sql`false`;
const survey360Rules: readonly Rule[] = [
  {
    types: ['survey360-activity'],
    objectCode: S360.activity.code,
    objectPermission: true,
    protocol: ['activityId', 'userIds', 'deleted'],
    resolve: survey360AuditScope('activity'),
    visible: inVisibleActivity,
  },
  {
    types: ['survey360-object', 'survey360-relation', 'survey360-confirmation'],
    objectCode: S360.relation.code,
    objectPermission: true,
    protocol: ['removed'],
    resolve: survey360AuditScope('relation'),
    visible: inVisibleActivity,
  },
  {
    types: ['survey360-sheet'],
    objectCode: S360.answer.code,
    objectPermission: true,
    resolve: survey360AuditScope('answer'),
    desensitize: SURVEY360_SHEET_DESENSITIZE,
    visible: inVisibleActivity,
  },
  {
    types: ['survey360-todo'],
    objectCode: S360.relation.code,
    objectPermission: true,
    // 第 2 轮 P2-6：不用固定字段清单绕过字段权限，人员 ID、状态按评价关系对象的查看字段裁剪
    protocol: ['activityId'],
    resolve: survey360AuditScope('relation'),
    visible: inVisibleActivity,
  },
  {
    types: ['survey360-report'],
    objectCode: S360.result.code,
    objectPermission: true,
    // 第 2 轮 P2-6：生成时间、模板、收件人邮箱按结果对象的查看字段裁剪；人数是转发回执的协议字段
    protocol: ['activityId', 'reportCount', 'recipientCount', 'unresolvedReports'],
    resolve: survey360AuditScope('relation'),
    visible: inVisibleActivity,
  },
  {
    types: ['survey360-person'],
    objectCode: S360.person.code,
    objectPermission: true,
    resolve: survey360AuditScope('person'),
    visible: byResolve,
  },
  {
    types: ['survey360-sync-conflict'],
    objectCode: S360.person.code,
    objectPermission: true,
    fixedFields: [
      'id',
      'employeeId',
      'candidatePersonIds',
      'matchedBy',
      'status',
      'resolution',
      'resolvedPersonId',
      'revision',
    ],
    resolve: survey360AuditScope('sync'),
    visible: byConflictEmployee,
  },
  { types: ['survey360-role', 'survey360-settings'], objectCode: S360.settings.code, visible: () => sql`true` },
  {
    types: ['survey360-questionnaire'],
    objectCode: S360.questionnaire.code,
    protocol: ['deleted'],
    visible: () => sql`true`,
  },
];

/**
 * 添加方案与扫码添加码的审计（R2-T01 §9.1～9.3）：与业务接口同一判定——方案按管理员 + addSchemes 字段权 + 目标组织范围，
 * 码按二维码对象的查看权与字段权 + 方案范围（采集码是租户级共用码，要求范围非空）。范围用 EXISTS 在分页前判定；
 * 只投影非敏感元数据（用途、方案、版本、状态、有效期），码明文、摘要与密文从不进审计，撤权后立刻不可见。
 */
const addSchemeAudit = (deps: Deps, ctx: TenantContext, scope: ModuleScope) =>
  codeAccess({ tenantId: ctx.tenantId, timezone: ctx.timezone, now: deps.clock() }, scope);

const SCHEME_AUDIT_SETTINGS = MODULE_OBJECTS.employmentSettings.code;
/** 方案快照里的字段；revokedCodes 是关联二维码的编号，按二维码对象的审计可见权另行增减（P2-5b）。 */
const SCHEME_AUDIT_KEYS = [
  'id',
  'revision',
  'name',
  'enabled',
  'validityDays',
  'orgId',
  'createdAt',
  'updatedAt',
  'fields',
  'archived',
] as const;

/**
 * 日志前后快照里的目标组织都要在查阅者当前范围内（P2-5a）：方案由 A 改到 B 后，只有 B 范围的查阅者
 * 既看不到创建那条（after 在 A）也看不到改组织那条（before 在 A），详情里也就拿不到 A 的组织 ID。
 * 只有空快照（SQL NULL，如创建的 before）不构成限制；非空快照（含 JSON 数组、标量、'null'）取不到 orgId 一律按缺失
 * 处理，fail-closed。
 */
const snapshotOrgVisible = (snapshot: SQL, roots: (roots: SQL) => SQL) => {
  const org = uuidOf(sql`${snapshot}->>'orgId'`);
  return sql`(CASE WHEN ${snapshot} IS NULL THEN true
    WHEN ${org} IS NULL THEN false ELSE ${roots(sql`SELECT ${org}`)} END)`;
};

const RULES: readonly Rule[] = [
  {
    types: ['onboarding-add-scheme'],
    objectCode: SCHEME_AUDIT_SETTINGS,
    async resolve(deps, ctx) {
      if (!(await deps.authorize({ ...ctx, action: 'admin.other_settings' }))) return null;
      const fields = [...ADD_SCHEMES_FIELDS];
      if (!(await deps.authorize({ ...ctx, action: 'object.view', resource: SCHEME_AUDIT_SETTINGS, fields })))
        return null;
      const scope = await resolveModuleScope(deps, ctx, undefined, SCHEME_AUDIT_SETTINGS);
      const access = addSchemeAudit(deps, ctx, scope);
      const now = { tenantId: ctx.tenantId, timezone: ctx.timezone, now: deps.clock() };
      return { extra: access.scheme, roots: (roots) => visibleRoots(now, scope, roots) };
    },
    // 关联码编号只给能看二维码审计的查阅者；无权即从列表、详情与字段筛选里一并去掉。
    async dynamicFields(deps, ctx) {
      const codes = await deps.authorize({ ...ctx, action: 'object.view', resource: QR_OBJECT, fields: [] });
      return new Set<string>([...SCHEME_AUDIT_KEYS, ...(codes ? ['revokedCodes'] : [])]);
    },
    visible: (_scope, row, viewer, { extra, roots }) => sql`EXISTS (
      SELECT 1 FROM ${onboardingAddSchemes}
      WHERE ${onboardingAddSchemes.tenantId} = ${viewer.tenantId}
        AND ${onboardingAddSchemes.id} = ${uuidOf(row.objectId)}
        AND ${extra}
    ) AND ${snapshotOrgVisible(row.before, roots!)} AND ${snapshotOrgVisible(row.after, roots!)}`,
  },
  {
    types: ['onboarding-public-code'],
    objectCode: QR_OBJECT,
    objectPermission: true,
    async resolve(deps, ctx) {
      const scope = await resolveModuleScope(deps, ctx, undefined, SCHEME_AUDIT_SETTINGS);
      return addSchemeAudit(deps, ctx, scope).code;
    },
    visible: (_scope, row, viewer, { extra }) => sql`EXISTS (
      SELECT 1 FROM ${onboardingPublicCodes}
      WHERE ${onboardingPublicCodes.tenantId} = ${viewer.tenantId}
        AND ${onboardingPublicCodes.id} = ${uuidOf(row.objectId)}
        AND ${extra}
    )`,
  },
  {
    types: [INTEGRATION_PLAN_AUDIT_TYPE],
    objectCode: PLAN_OBJECT,
    objectPermission: true,
    async dynamicFields(_deps, _ctx, objectFields) {
      // F-087〔21〕：列表 SQL 和详情投影共用解析后的字段集合，任务别名按当前融入字段权加入。
      const fields = new Set(['id', 'staffId', 'attempt', 'status', 'revision', 'taskCount', 'replayed', 'planStatus']);
      const task = { taskId: 'id', taskStatus: 'status', taskRevision: 'revision' };
      for (const [key, code] of Object.entries(task)) if (!objectFields || objectFields.has(code)) fields.add(key);
      return fields;
    },
    async resolve(deps, ctx) {
      if (!(await deps.authorize({ ...ctx, action: 'object.view', resource: EMPLOYMENT }))) return null;
      const [employment, integration] = await Promise.all([
        resolveModuleScope(deps, ctx, undefined, EMPLOYMENT),
        resolveModuleScope(deps, ctx, undefined, PLAN_OBJECT),
      ]);
      return planVisibleForPlanSql({ employment, integration }, tenantLocalDate(deps.clock(), ctx.timezone));
    },
    visible: (_scope, row, viewer, { extra }) => sql`EXISTS (
      SELECT 1 FROM onboarding_integration_plans p
      WHERE p.tenant_id = ${viewer.tenantId} AND p.id = ${uuidOf(row.objectId)} AND ${extra})`,
  },
  {
    types: ['onboarding-integration-scheme'],
    objectCode: SCHEME_SETTINGS,
    // 方案字段权覆盖整个设置 DTO；保留其多语言、筛选和提醒的嵌套审计值。
    async resolve(deps, ctx) {
      if (!(await deps.authorize({ ...ctx, action: 'admin.other_settings' }))) return null;
      if (
        !(await deps.authorize({
          ...ctx,
          action: 'object.view',
          resource: SCHEME_SETTINGS,
          fields: SCHEME_FIELDS,
        }))
      )
        return null;
      const scope = await resolveModuleScope(deps, ctx, undefined, SCHEME_SCOPE);
      return scopeSql(scope, { org: sql`scheme_org.org_id` });
    },
    visible: (_scope, row, viewer, { extra }) => sql`NOT EXISTS (
      SELECT 1 FROM (
        SELECT org_id FROM onboarding_integration_scope_orgs
        WHERE tenant_id = ${viewer.tenantId} AND scheme_id = ${uuidOf(row.objectId)}
        UNION ALL SELECT value::uuid FROM jsonb_array_elements_text(${row.before}->'orgIds')
        UNION ALL SELECT value::uuid FROM jsonb_array_elements_text(${row.after}->'orgIds')
      ) AS scheme_org WHERE NOT (${extra})
    )`,
  },
  {
    types: ['Account.Avatar'],
    objectCode: 'Account.Avatar',
    fixedFields: [
      'revision',
      'avatar',
      'avatar.id',
      'avatar.filename',
      'avatar.contentType',
      'avatar.byteSize',
      'avatar.sha256',
      'avatar.status',
    ],
    resolve: async () => sql`true`,
    visible: (_scope, row, viewer) => sql`${row.objectId}=${viewer.userId} AND ${row.actor}=${viewer.userId}::uuid`,
  },
  ...survey360Rules,
  {
    // DEC-216 / F-007：联动汇总按任职查看规则判定，人数按本组织本次联动的可见逐条审计重算。
    types: ['org-adjustment-run'],
    objectCode: EMPLOYMENT,
    fixedFields: ['effectiveDate', 'employeeCount'],
    visible: (scope, row, viewer, inputs) =>
      sql`EXISTS (${orgAdjustmentChildren(scope, row, viewer, inputs.objectFields)})`,
  },
  {
    // DEC-216 / F-021：任务回执只走逐条归属的操作日志，不公开 outbox 请求/完成载荷里的全量目标数组。
    types: ['job-sequence-sync'],
    objectCode: EMPLOYMENT,
    visible: (scope, row, viewer, inputs) => {
      if (inputs.objectFields && !inputs.objectFields.has('sequenceId')) return sql`false`;
      const owner = employmentCreator(viewer.tenantId, row.objectId, true);
      return sql`(${row.after} IS NULL AND ${row.employee} IS NOT NULL AND ${employmentVisibilitySql(scope, {
        employee: row.employee,
        department: row.org,
        creator: owner,
      })})`;
    },
  },
  {
    // R2-T03：离职单、撤销记录、效果台账与任职业务同一口径（设计 §9；写入时显式传 scope.employeeId）
    types: [
      'employment-record',
      'employment-business',
      'transfer-request',
      'employment_assignment',
      'exit-request',
      'exit-cancellation',
      'exit-effect',
      'exit-account-task',
    ],
    objectCode: EMPLOYMENT,
    visible: (scope, row, viewer) => {
      const owner = ownedBy(row, employmentCreator(viewer.tenantId, row.objectId, true));
      const visible = employmentVisibilitySql(scope, { employee: row.employee, department: row.org, creator: owner });
      return anchored(scope, row.employee, visible, owner);
    },
  },
  {
    // F-640 DEC-1158：迟到调动对范围外的命中目标未同步时留给有权者的“需补处理”提醒。只按目标记录所在部门（行的 org）判断，
    // 不按员工当前任职：员工已因这次调动进入受限操作人的范围，按员工判断会让操作人看到自己无权的目标的存在。
    types: ['employment-late-skip'],
    objectCode: EMPLOYMENT,
    fixedFields: ['lateSkipHint', 'lateSkipTarget', 'lateSkipFields'],
    visible: (scope, row) => (scope.all ? sql`true` : scopeSql(scope, { org: row.org })),
  },
  transferLinkageRule(),
  insuranceArchiveRule(),
  partTimeRule(PART_TIME_AUDIT_OBJECTS.record, partTimeRecordCreator),
  partTimeRule(PART_TIME_AUDIT_OBJECTS.request, partTimeRequestCreator),
  // F-278 意向退休申请：写入时显式归属员工 + 申请时部门快照（部门不可改），与兼职申请同一入口，创建人 = 申请发起人
  partTimeRule(INTENTION_AUDIT_TYPE, intentionCreator),
  {
    // R2 BE-15b1 试用期考核：写入时显式归属考核对象与其创建时的主职部门，按人员 / 部门维度判断（与考核列表同一口径，
    // 没有“使用用户”维度）；自评、评价、转正意见等字段按考核对象的字段权限裁剪
    types: ['probation-assessment'],
    objectCode: PROBATION_ASSESSMENT_OBJECT,
    visible: (scope, row) => anchored(scope, row.employee, scopeSql(scope, { person: row.employee, org: row.org })),
  },
  {
    // R2-T09a 职责转交记录：写入时显式归属被转交人，与转交记录列表同一口径（DT-R9，只按人员维度）
    types: ['duty-transfer-record'],
    objectCode: DUTY_TRANSFER_OBJECT,
    visible: (scope, row) => anchored(scope, row.employee, scopeSql(scope, { person: row.employee })),
  },
  personRule(['employment_employee'], 'TenantBase.Employee', (row, viewer) =>
    employmentCreator(viewer.tenantId, row.employee),
  ),
  personRule([PERSONNEL_OBJECT, 'personnel-order-code'], PERSONNEL_OBJECT, (row, viewer) =>
    employmentCreator(viewer.tenantId, row.employee),
  ),
  {
    // 序码重算汇总（第四轮 N4）：变化人数是人员派生计数，不能按配置公开——同一命令的逐人序码日志至少一条可见才返回，
    // 展示的变化人数按可见的逐人日志重新计数（routes.ts）；看全部的查看人看到原值
    types: ['personnel-order-run'],
    objectCode: PERSONNEL_OBJECT,
    fixedFields: ['changed', 'businessDate', 'outcome', 'revision'],
    visible: (scope, row, viewer, inputs) =>
      scope.all ? sql`true` : sql`EXISTS (${orderCodeChildren(scope, row, viewer, inputs.objectFields)})`,
  },
  ...Object.values(SUBSETS).map((subset) =>
    personRule([subset.objectCode], subset.objectCode, (row, viewer) => {
      const table = sql.identifier(subset.table);
      return sql`(SELECT s.created_by FROM ${table} s WHERE s.tenant_id = ${viewer.tenantId}
        AND s.id = ${uuidOf(row.objectId)})`;
    }),
  ),
  personRule([PERSONNEL_REQUEST_OBJECT], PERSONNEL_REQUEST_OBJECT, (row, viewer) => {
    return sql`(SELECT r.created_by FROM personnel_change_requests r WHERE r.tenant_id = ${viewer.tenantId}
      AND r.id = ${uuidOf(row.objectId)})`;
  }),
  personRule([CONTRACT_OBJECT], CONTRACT_OBJECT, (row, viewer) => {
    const id = uuidOf(row.objectId);
    return sql`COALESCE(
      (SELECT c.created_by FROM contract_records c WHERE c.tenant_id = ${viewer.tenantId} AND c.id = ${id}),
      (SELECT r.created_by FROM contract_requests r WHERE r.tenant_id = ${viewer.tenantId} AND r.id = ${id}))`;
  }),
  // F-489（DEC-830③）+ F-509（DEC-853 / DEC-855 口径 A）：F-482 统计报表导出日志（behavior=export，对象类型 = 报表所属的
  // 人事分析对象，对象编号 = 报表编码）。导出日志没有人员 / 组织归属也没有逐行明细：有日志审计能力（入口门禁）又有该报表对象
  // 查看权（resolveRule 的 object.view）的人看全部人的导出，不再按数据范围或“本人导出”过滤；没有查看权、别的租户仍看不到。
  // 不新增授权项、不新增口径；失败导出不写审计（DEC-846①）。
  ...[HR_MOVEMENT_REPORT_OBJECT, HR_STRUCTURE_REPORT_OBJECT].map((code): Rule => ({
    types: [code],
    objectCode: code,
    visible: () => sql`true`,
  })),
  // R2 BE-14a：Offer 审计归属录用部门，创建人取审计的首条 offer.create（删除后仍可判断）
  orgRule(['offer'], OFFER_OBJECT, (row, viewer) => creatorSql(viewer.tenantId, row.objectId, 'offer.create', 'offer')),
  // R2 BE-14a3：批量审批单归属审批主体组织，按 Offer 对象的组织范围查看
  orgRule(['offer_batch_approval'], OFFER_OBJECT, (row, viewer) =>
    creatorSql(viewer.tenantId, row.objectId, 'offer_batch_approval.create', 'offer_batch_approval'),
  ),
  orgRule(['organization'], ORG, (row, viewer) =>
    creatorSql(viewer.tenantId, row.objectId, 'org.create', 'organization'),
  ),
  {
    // F-602：记录与归属查询同一按钮和编辑权；快照、差异和字段筛选复用 Organization 的字段权限。
    ...orgRule([LEGAL_ENTITY_AUDIT_TYPE], ORG, (row, viewer) =>
      creatorSql(viewer.tenantId, row.objectId, 'org.create', 'organization'),
    ),
    authorize: (deps, ctx) => maySetLegalEntity(deps.authorize, ctx),
  },
  // 逐行回执：归属是导入的组织（冲突行为上级组织），创建人按该组织判断（与 authorizeOrgResult 一致）
  orgRule(['org_import_result'], ORG, (row, viewer) =>
    creatorSql(viewer.tenantId, sql`${row.org}`, 'org.create', 'organization'),
  ),
  // 组织编码预占：业务接口 visible(scope, undefined) 只有看全部才能操作
  { types: ['org_code_reservation'], objectCode: ORG, visible: seeAllOnly },
  // R2 BE-8a 黑名单没有组织字段：与业务接口一致只认看全部；证件号 / 手机 / 邮箱按黑名单对象字段权限裁剪
  { types: ['blacklist'], objectCode: MODULE_OBJECTS.blacklist.code, visible: seeAllOnly },
  // DEC-216 / F-018：带编增减与回退沿用容量对象归属；细分数组另按子字段投影。
  orgRule(['establishment-capacity'], ESTABLISHMENT, (row, viewer) =>
    creatorSql(viewer.tenantId, row.objectId, 'establishment.capacity.create', 'establishment-capacity'),
  ),
  {
    // 编制方案没有组织字段：只认看全部（DEC-121 的数据集看全部）或创建人
    types: ['establishment-scheme'],
    objectCode: ESTABLISHMENT,
    view: ESTABLISHMENT_SCHEME_DATASOURCE,
    visible: (scope, row, viewer) =>
      scopeSql(scope, {
        creator: ownedBy(
          row,
          creatorSql(viewer.tenantId, row.objectId, 'establishment.scheme.create', 'establishment-scheme'),
        ),
      }),
  },
  { types: ['establishment-copy-job'], objectCode: ESTABLISHMENT, visible: copyJobVisible },
  { types: ['establishment-notification'], objectCode: ESTABLISHMENT, visible: notificationVisible },
  { types: ['establishment-movement'], objectCode: ESTABLISHMENT, visible: movementVisible },
  orgRule(['positions'], JOB_OBJECT_CODES.positions, (row, viewer) =>
    creatorSql(viewer.tenantId, jobObject(row), 'job.create', 'positions'),
  ),
  // 全局职务体系对象没有组织字段：只认看全部或创建人（与职务模块列表一致）
  ...GLOBAL_JOB_KINDS.map((kind): Rule => ({
    types: [kind],
    objectCode: JOB_OBJECT_CODES[kind],
    visible: (scope, row, viewer) =>
      scopeSql(scope, { creator: ownedBy(row, creatorSql(viewer.tenantId, jobObject(row), 'job.create', kind)) }),
  })),
  // R3-T01 人才标准（TalentCenter，DEC-281⑨）：与业务接口一致按所属管理单元（日志写入时的所属组织）裁剪，“使用用户”
  // 按保留的创建元数据（DEC-198，对象删除后仍可判断）；发展建议类型是字典，只认看全部或创建人（DEC-121）
  ...(Object.keys(TALENT_OBJECTS) as TalentObject[]).map((object): Rule => {
    const code = TALENT_OBJECTS[object].code;
    const creator = (row: Row, viewer: Viewer) =>
      creatorSql(viewer.tenantId, row.objectId, `${TALENT_AUDIT_ACTIONS[object]}.create`, code);
    if (!isTalentDictionary(object)) return orgRule([code], code, creator);
    return {
      types: [code],
      objectCode: code,
      visible: (scope, row, viewer) => scopeSql(scope, { creator: ownedBy(row, creator(row, viewer)) }),
    };
  }),
  // R3-T04 人才盘点设置类对象（准备度等，设计 §6.1 configRule）：没有组织字段，只认看全部或创建人（DEC-121），
  // 创建人按保留的创建元数据判断（DEC-198，删除后仍可判断）；字段按对象当前字段权限裁剪
  ...TALENT_REVIEW_CONFIG_OBJECTS.map((object): Rule => {
    const code = TALENT_REVIEW_OBJECTS[object].code;
    return {
      types: [code],
      objectCode: code,
      visible: (scope, row, viewer) =>
        scopeSql(scope, {
          creator: ownedBy(
            row,
            creatorSql(viewer.tenantId, row.objectId, `${TALENT_REVIEW_AUDIT_ACTIONS[object]}.create`, code),
          ),
        }),
    };
  }),
  // R3-T04 盘点模板（设计 §6.1）：按所属组织（日志写入时的所属组织）裁剪，“创建人”按保留的创建元数据（DEC-198）；
  // 向下公开只放开业务查看与选用，不放开审计（同 IDP 🟡 K-23）
  ...TALENT_REVIEW_ORG_OBJECTS.map((object) =>
    orgRule([TALENT_REVIEW_OBJECTS[object].code], TALENT_REVIEW_OBJECTS[object].code, (row, viewer) =>
      creatorSql(
        viewer.tenantId,
        row.objectId,
        `${TALENT_REVIEW_AUDIT_ACTIONS[object]}.create`,
        TALENT_REVIEW_OBJECTS[object].code,
      ),
    ),
  ),
  ...successionRules(),
  {
    // Q-M0-126：模型图没有独立可见性设置，日志同样随标准对象查看权与当前管理单元范围。
    ...orgRule([MODEL_IMAGE_AUDIT_TYPE], TALENT_OBJECTS.criterion.code, (row, viewer) =>
      creatorSql(viewer.tenantId, row.objectId, 'talent.criterion.create', TALENT_OBJECTS.criterion.code),
    ),
    fixedFields: [
      'modelImage',
      'revision',
      'modelImage.id',
      'modelImage.filename',
      'modelImage.contentType',
      'modelImage.byteSize',
      'modelImage.sha256',
      'modelImage.status',
    ],
  },
  {
    // 审批实例 / 任务：审批管理员按钮（转交 / 干预 / 查看流程日志）+ 任职或合同范围（与审批中心管理员视图一致）
    types: ['approval-instance', 'approval-task'],
    objectCode: APPROVAL_INSTANCE_OBJECT,
    fixedFields: APPROVAL_FLOW_FIELDS,
    resolve: (deps, ctx) => adminScope(deps, ctx, ['adminTransfer', 'adminIntervene', 'adminLogs']),
    visible: (_scope, row, viewer, { extra: admin }) =>
      admin
        ? sql`EXISTS (SELECT 1 FROM approval_instances i WHERE i.tenant_id = ${viewer.tenantId}
            AND i.id = COALESCE(
              (SELECT t.instance_id FROM approval_tasks t WHERE t.tenant_id = ${viewer.tenantId}
                AND t.id = ${uuidOf(row.objectId)}),
              ${uuidOf(row.objectId)})
            AND ${admin})`
        : sql`false`,
  },
  // R3-T07 个人发展计划配置（IDP 应用，PR 描述矩阵 A）：与业务接口一致按所属组织（日志写入时流程 / 模板的所属组织）
  // 裁剪，“使用用户”按保留的创建元数据（DEC-198）；向下公开只放开业务查看与选用，不放开审计（🟡 K-23）
  ...IDP_ORG_OBJECTS.map((object): Rule => {
    const code = IDP_OBJECTS[object].code;
    return orgRule([code], code, (row, viewer) =>
      creatorSql(viewer.tenantId, row.objectId, `${IDP_AUDIT_ACTIONS[object]}.create`, code),
    );
  }),
  // R3-T02 任职资格（Qualification）与人才评定配置（TEvaluation），设计 §8：带资源集合 / 所属组织的对象按日志写入时的
  // 所属组织裁剪，不因向下公开放宽；字典只认看全部或创建人（DEC-121）。流程对象（员工评定数据等）按注入的
  // activityPersonRule，未注入前不返回（P0 契约）。
  ...qualificationRules(),
  ...appConfigRules(EVALUATION_OBJECTS, EVALUATION_AUDIT_ACTIONS, EVALUATION_ORG_OBJECTS),
  ...evaluationFlowRules(),
  // R3-T07 PR-B：计划及其组成部分按计划员工、关键信息按员工（带教按被带教人）归属，与业务接口的范围一致（K-50）；
  // 关键信息另要求日志前后快照涉及的全部员工 / 组织都在范围内（带教双方、轮岗部门，第 2 轮 P2-1）
  ...IDP_PERSON_OBJECTS.map((object): Rule => {
    const code = IDP_OBJECTS[object].code;
    const rule = personRule([code], code, (row, viewer) =>
      creatorSql(viewer.tenantId, row.objectId, `${IDP_AUDIT_ACTIONS[object]}.create`, code),
    );
    const spec = (KEY_INFO as Partial<Record<string, KeyInfoSpec>>)[object];
    if (!spec) return rule;
    const snapshot = (scope: ModuleScope, value: SQL) =>
      sql`(${value} IS NULL OR ${keyInfoScopeSql(scope, spec, keyInfoSnapshot(value))})`;
    return {
      ...rule,
      visible: (scope, row, viewer, inputs) =>
        sql`(${rule.visible(scope, row, viewer, inputs)} AND ${snapshot(scope, row.before)}
          AND ${snapshot(scope, row.after)})`,
    };
  }),
];

/** 同一次序码重算命令写下的、查看人可见的逐人序码日志（别名 p）。 */
function orderCodeChildren(scope: ModuleScope, row: Row, viewer: Viewer, fields?: ReadonlySet<string>): SQL {
  const child: Row = {
    objectId: sql`p.object_id`,
    employee: sql`p.scope_employee_id`,
    org: sql`p.scope_org_id`,
    before: sql`p.before`,
    after: sql`p.after`,
    commandId: sql`p.command_id`,
    actor: null,
  };
  const person = scopeSql(scope, {
    person: child.employee,
    creator: employmentCreator(viewer.tenantId, child.employee),
  });
  return sql`SELECT 1 FROM audit_events p WHERE p.tenant_id = ${viewer.tenantId}
    AND p.object_type = 'personnel-order-code' AND p.command_id = ${row.commandId}
    AND ${anchored(scope, child.employee, person)} AND ${changedVisible('p', fields)}`;
}

/** 通过同事务 outbox 的组织归属区分同一导入命令里的多行，不能把整批人数算给每个组织。 */
function orgAdjustmentChildren(scope: ModuleScope, row: Row, viewer: Viewer, fields?: ReadonlySet<string>): SQL {
  const visible = employmentVisibilitySql(scope, {
    employee: sql`p.scope_employee_id`,
    department: sql`p.scope_org_id`,
    creator: employmentCreator(viewer.tenantId, sql`p.object_id`, true),
  });
  return sql`SELECT 1 FROM audit_events p WHERE p.tenant_id=${viewer.tenantId}
    AND p.command_id=${row.commandId} AND p.object_type='employment-record' AND p.action='employment.record.create'
    AND EXISTS (SELECT 1 FROM employment_outbox o WHERE o.tenant_id=p.tenant_id AND o.command_id=p.command_id
      AND o.object_id=${uuidOf(sql`p.object_id`)} AND o.event_type=p.action
      AND o.payload->'meta'->>'organizationId'=${row.objectId})
    AND p.scope_employee_id IS NOT NULL AND ${visible} AND ${changedVisible('p', fields)}`;
}

/** 复制任务：所有编制都在范围内（或任务由本人创建），与 visibleCopyJob 一致。 */
function copyJobVisible(scope: ModuleScope, row: Row, viewer: Viewer): SQL {
  const id = uuidOf(row.objectId);
  return sql`EXISTS (SELECT 1 FROM establishment_copy_jobs j WHERE j.tenant_id = ${viewer.tenantId} AND j.id = ${id}
    AND EXISTS (SELECT 1 FROM establishment_copy_job_items ci WHERE ci.tenant_id = j.tenant_id AND ci.job_id = j.id)
    AND NOT EXISTS (SELECT 1 FROM establishment_copy_job_items ci
      JOIN establishment_objects co ON co.tenant_id = ci.tenant_id AND co.id = ci.capacity_id
      WHERE ci.tenant_id = j.tenant_id AND ci.job_id = j.id
        AND NOT (${scopeSql(scope, { org: sql`co.org_id`, creator: sql`j.created_by` })})))`;
}

/** 占编：调出、调入组织都在范围内（与编制通知的占编分支一致）。 */
function movementVisible(scope: ModuleScope, row: Row, viewer: Viewer): SQL {
  return sql`EXISTS (SELECT 1 FROM (
      SELECT mv.source_org_id, mv.target_org_id FROM establishment_movement_versions mv
      WHERE mv.tenant_id = ${viewer.tenantId} AND mv.movement_id = ${uuidOf(row.objectId)}
      ORDER BY mv.version_no DESC LIMIT 1) m
    WHERE ${scopeSql(scope, { org: sql`m.source_org_id` })} AND ${scopeSql(scope, { org: sql`m.target_org_id` })})`;
}

/** 编制通知：只有接收人本人，且通知涉及的复制任务 / 占编在范围内（与 listNotifications 一致）。 */
function notificationVisible(scope: ModuleScope, row: Row, viewer: Viewer): SQL {
  const job = copyJobVisible(scope, { ...row, objectId: sql`n.job_id::text` }, viewer);
  const movement = movementVisible(scope, { ...row, objectId: sql`n.movement_id::text` }, viewer);
  return sql`EXISTS (SELECT 1 FROM establishment_notifications n WHERE n.tenant_id = ${viewer.tenantId}
    AND n.id = ${uuidOf(row.objectId)} AND n.recipient_user_id = ${viewer.userId}::uuid
    AND ((n.job_id IS NOT NULL AND ${job}) OR (n.movement_id IS NOT NULL AND ${movement})))`;
}

const RULE_BY_TYPE = new Map(RULES.flatMap((rule) => rule.types.map((type) => [type, rule] as const)));

/** 对象类型是否已登记查看规则（业务规则或 DEC-203 配置对象）；未登记的在审计查询里一律不返回。 */
export function auditObjectRegistered(objectType: string): boolean {
  return RULE_BY_TYPE.has(objectType) || AUDIT_CONFIG_OBJECT_TYPES.has(objectType);
}

interface ResolvedRule {
  /** 逐行脱敏（DEC-340③ / DEC-355②）：该行展示脱敏版本的谓词；fullFields 给能看完整版的行。 */
  readonly withheld?: SQL;
  readonly fullFields?: ReadonlySet<string> | undefined;
  /** 该行不展示逐份答案的谓词（DEC-358②）；allFields 是不限字段时的对象全部字段。 */
  readonly answersWithheld?: SQL;
  readonly allFields?: ReadonlySet<string>;
  readonly linkage?: LinkageAudit;
  readonly rule: Rule;
  readonly scope: ModuleScope;
  readonly inputs: RuleInputs;
  /** 展示与字段筛选用的查看字段；undefined = 不限字段（看全部 / 可信端口）。 */
  readonly fields: ReadonlySet<string> | undefined;
}

/**
 * 配置类日志的字段权限（第四轮 N1）：DEC-203 只放宽“谁能看到”，字段权限照常——有字段权限定义的配置对象按其权限
 * 对象裁剪差异、文本、前后值与字段筛选；合同主数据按动作映射；调动表单按任职字段裁剪表单里的字段配置；恢复对账
 * 只展示授权镜像与流程重新发布的条数（接管任务数、问题清单属于业务派生信息，不在审计中展示）。
 * 未列出的配置对象（企业设置、权限、许可、各模块的开关类设置）没有字段权限定义，不裁剪。
 */
interface ConfigFields {
  /** 字段权限对象。 */
  readonly code?: string;
  /** 始终可见的协议键（如表单名称）。 */
  readonly protocol?: readonly string[];
  /** 调动表单：字段配置里的预置字段写作 preset:<字段>，按任职字段 <字段> 判断。 */
  readonly presets?: boolean;
  /** 固定可见的键（不按字段权限解析）。 */
  readonly fixed?: readonly string[];
  /** 审计键不在字段目录里的对象（F-326 变量与矩阵）：由「审批流程」权限推出精确键与受控动态路径。 */
  readonly derive?: (viewable: ReadonlySet<string> | undefined) => ReadonlySet<string> | undefined;
}

const CONFIG_FIELDS_BY_TYPE: Readonly<Record<string, ConfigFields>> = {
  employment_settings: { code: 'TenantBase.EmploymentSettings' },
  transfer_settings: { code: 'TenantBase.EmploymentSettings' },
  employment_form: { code: 'TenantBase.EmploymentSettings' },
  employment_type: { code: MODULE_OBJECTS.employmentType.code },
  exit_dictionary: { code: 'TenantBase.EmploymentSettings' },
  offer_dictionary: { code: 'TenantBase.EmploymentSettings' },
  'onboarding-integration-task-pool': {
    code: MODULE_OBJECTS.employmentSettings.code,
    // 任务池表单和考核动作属于同一设置字段，审计以完整路径投影它们。
    derive: (viewable) =>
      viewable?.has('integrationTaskPool') ? new Set([...viewable, 'integrationTaskPool.action']) : viewable,
  },
  'onboarding-welcome-letter': { code: MODULE_OBJECTS.employmentSettings.code },
  'onboarding-handbook': { code: MODULE_OBJECTS.employmentSettings.code },
  blacklist_rule: { code: 'TenantBase.EmploymentSettings' },
  exit_handover_item: { code: 'TenantBase.EmploymentSettings' },
  retirement_rule: { code: 'TenantBase.EmploymentSettings' },
  retirement_identity_type: { code: 'TenantBase.EmploymentSettings' },
  employment_custom_field: { code: 'TenantBase.EmploymentCustomField' },
  'esign-template': { code: MODULE_OBJECTS.eSignSettings.code },
  'esign-scene-settings': { code: MODULE_OBJECTS.eSignSettings.code },
  'approval-process': { code: 'TenantBase.ApprovalProcess' },
  // F-326：变量与矩阵的审计键（dataType / defaultValue、动态的 row:<id> / column:<id>、删除快照）不在审批流程字段目录
  // 里，由审批流程权限推出精确键与受控动态路径（controlled-fields.ts），没有权限时 fail-closed
  'approval-public-variable': { code: 'TenantBase.ApprovalProcess', derive: approvalPublicVariableFields },
  'approval-application-variable': { code: 'TenantBase.ApprovalProcess', derive: approvalContentFields },
  'approval-matrix': { code: 'TenantBase.ApprovalProcess', derive: approvalContentFields },
  'approval-matrix-row': { code: 'TenantBase.ApprovalProcess', derive: approvalContentFields },
  transfer_form: {
    code: EMPLOYMENT,
    presets: true,
    protocol: ['id', 'name', 'processCode', 'grouped', 'isStandard', 'customMode', 'autoPopulate', 'revision'],
  },
};

const CONFIG_FIELDS_BY_ACTION: Readonly<Record<string, ConfigFields>> = {
  'contract.types.save': { code: MODULE_OBJECTS.contractType.code },
  'contract.companies.save': { code: MODULE_OBJECTS.contractCompany.code },
  'contract.rule.save': { code: MODULE_OBJECTS.contractRules.code },
  'contract.settings.update': { code: MODULE_OBJECTS.contractSettings.code },
  // 恢复对账只展示授权镜像各表的改动条数（按明确路径 changed.<授权表>）、跳过数与流程重新发布数（第五轮 P3）
  'tenant.restore.reconcile': {
    fixed: [...AUTHORIZATION_TABLES.map((table) => `changed.${table}`), 'skipped', 'republished'],
  },
};

export interface AuditViewer {
  /** 数据变更日志的行级可见谓词（含字段筛选的可见性）。 */
  readonly dataChanges: SQL;
  /** 对象操作日志的行级可见谓词（逐行归属的任务至少一行可见）。 */
  readonly operationLogs: SQL;
  /** 对象操作日志里可见行的行号（jsonb 数组；没有逐行归属的任务为 NULL）。 */
  readonly visibleRows: SQL;
  /** 人员派生计数按可见行重新计算的结果（序码重算汇总的变化人数，第四轮 N4）；不需要重算的为 NULL。 */
  readonly visibleCount: SQL;
  /** 联动逐条解析的完整可见路径与展开差异；其他对象保持原始 changes。 */
  readonly linkagePaths: SQL;
  readonly eventChanges: SQL;
  /** 该行只展示脱敏版本（DEC-340③ / DEC-355②）：不展示对象编号、命令 ID 与来源，按它们筛选时排除。 */
  readonly withheld: SQL;
  /** 该行不展示逐份答案（DEC-358②），与 withheld 分别判断。 */
  readonly answersWithheld: SQL;
  readonly integrationFormVisible: SQL;
  /** 查询出口按查看人当前的源对象范围与源字段权裁剪“带出值”（任职资格，qualification-sources.ts）。 */
  readonly redact: SourceRedactor['redact'];
  /** 该日志适用的查看字段；undefined = 不限字段。row = 该行的 withheld / answersWithheld 列（不传按脱敏处理）。 */
  fieldsOf(
    objectType: string,
    action?: string | null,
    paths?: readonly string[] | null,
    row?: RowMasks,
  ): ReadonlySet<string> | undefined;
}

/** 逐行脱敏列（DEC-340③ / DEC-355② / DEC-358②）：false = 该行可看完整身份 / 逐份答案。 */
interface RowMasks {
  readonly withheld?: boolean | null;
  readonly answersWithheld?: boolean | null;
  readonly integrationFormVisible?: boolean | null;
}

const EVENT = 'audit_events';
const TASK = 'audit_operation_logs';

function visibleEventScopes(
  entries: Iterable<ResolvedRule>,
  viewer: Viewer,
  field: string | undefined,
  integrationFormVisible: SQL,
) {
  return [...entries].map(
    (entry) => sql`(${eventTypes(entry.rule)}
      AND ${entry.rule.visible(entry.scope, rowOf(EVENT), viewer, entry.inputs)}
      AND ${entry.linkage?.visible ?? sql`true`}
      AND ${
        entry.rule.types.includes(INTEGRATION_PLAN_AUDIT_TYPE)
          ? integrationAuditFieldScope([...(entry.fields ?? [])], field, integrationFormVisible)
          : (entry.linkage?.matches(field) ?? entryFieldScope(entry, field))
      })`,
  );
}

/** 在查询事务之外解析（范围解析各自开租户事务）；返回的谓词放进查询的 WHERE，分页之前生效。 */
export async function auditViewer(deps: Deps, ctx: TenantContext, field?: string): Promise<AuditViewer> {
  const present = await withTenant(deps.db, ctx.tenantId, (tx) => objectTypesIn(tx, ctx.tenantId));
  const resolved = new Map<Rule, ResolvedRule>();
  for (const type of present) {
    const rule = RULE_BY_TYPE.get(type);
    if (!rule || resolved.has(rule)) continue;
    const entry = await resolveRule(deps, ctx, rule);
    if (entry) resolved.set(rule, entry);
  }
  const config = await resolveConfigFields(deps, ctx, present);
  const viewer = { tenantId: ctx.tenantId, userId: ctx.userId };
  const redact = await auditRedactors(deps, ctx, present);
  const integration = resolved.get(RULE_BY_TYPE.get(INTEGRATION_PLAN_AUDIT_TYPE)!);
  const integrationFormVisible =
    integration && (integration.inputs.objectFields?.has('formValues') ?? true)
      ? integrationFormVisibleSql(ctx)
      : sql`false`;
  const events = visibleEventScopes(resolved.values(), viewer, field, integrationFormVisible);
  const item = itemRow();
  // transfer-linkage 目前只写数据变更事件；未来新增任务写入须单独登记逐行字段规则。
  const tasks = [...resolved.values()]
    .filter((entry) => !entry.linkage)
    .map((entry) => {
      const types = sql`${sql.identifier(TASK)}.object_type = ANY(${textArray(entry.rule.types)})`;
      const itemVisible = entry.rule.visible(entry.scope, item, viewer, entry.inputs);
      return {
        whole: sql`(${types} AND (CASE WHEN ${hasItems()}
        THEN EXISTS (SELECT 1 FROM jsonb_array_elements(${sql.identifier(TASK)}.items) item WHERE ${itemVisible})
        ELSE ${entry.rule.visible(entry.scope, rowOf(TASK), viewer, entry.inputs)} END))`,
        rows: sql`WHEN ${types} THEN ${itemVisible}`,
      };
    });
  const rowsCase = tasks.length
    ? sql`CASE ${sql.join(
        tasks.map((task) => task.rows),
        sql` `,
      )} ELSE false END`
    : sql`false`;
  const orderRun = RULE_BY_TYPE.get('personnel-order-run')!;
  const run = resolved.get(orderRun);
  const orgRun = resolved.get(RULE_BY_TYPE.get('org-adjustment-run')!);
  const linkage = [...resolved.values()].find((entry) => entry.linkage)?.linkage;
  const capacityFields = resolved.get(RULE_BY_TYPE.get('establishment-capacity')!)?.fields;
  const normalChanges =
    capacityFields instanceof CapacityAuditFields
      ? sql`CASE WHEN audit_events.object_type='establishment-capacity'
      THEN ${capacityAuditChanges(capacityFields, sql`audit_events.changes`)} ELSE audit_events.changes END`
      : sql`audit_events.changes`;
  return {
    linkagePaths: linkage
      ? sql`CASE WHEN audit_events.object_type=${TRANSFER_LINKAGE} THEN ${linkage.paths} END`
      : sql`NULL::text[]`,
    eventChanges: linkage
      ? sql`CASE WHEN audit_events.object_type=${TRANSFER_LINKAGE} THEN ${linkage.changes}
          ELSE ${normalChanges} END`
      : normalChanges,
    dataChanges: sql`(${sql.join([...events, configPredicate(config, field)], sql` OR `)})`,
    operationLogs: sql`(${sql.join([...tasks.map((task) => task.whole), configTypes(TASK)], sql` OR `)})`,
    visibleRows: sql`(CASE WHEN ${hasItems()} THEN (SELECT COALESCE(jsonb_agg(item->'rowIndex'), '[]'::jsonb)
      FROM jsonb_array_elements(${sql.identifier(TASK)}.items) item WHERE ${rowsCase}) END)`,
    visibleCount: sql`COALESCE(${run && !run.scope.all ? orderRunCount(run, viewer) : sql`NULL::int`},
      ${orgRun ? orgAdjustmentCount(orgRun, viewer) : sql`NULL::int`})`,
    withheld: maskColumn([...resolved.values()], 'withheld'),
    answersWithheld: maskColumn([...resolved.values()], 'answersWithheld'),
    integrationFormVisible,
    redact,
    fieldsOf: (objectType, action, paths, row) => {
      if (objectType === TRANSFER_LINKAGE) return new ExactAuditFields(paths ?? []);
      const configured = config.get(configKey(objectType, action));
      if (configured) return configured.fields;
      if (isConfigLog(objectType, action)) return undefined;
      const rule = RULE_BY_TYPE.get(objectType);
      const entry = rule ? resolved.get(rule) : undefined;
      if (objectType === INTEGRATION_PLAN_AUDIT_TYPE)
        return new IntegrationFormAuditFields(entry?.fields ?? [], row?.integrationFormVisible === true);
      return entry?.withheld ? maskedFields(entry, action, row) : entry?.fields;
    },
  };
}

/** 逐行脱敏列（DEC-340③ / DEC-355② / DEC-358②）：脱敏规则的行按其谓词，其他行 false。 */
function maskColumn(entries: readonly ResolvedRule[], mask: 'withheld' | 'answersWithheld'): SQL {
  const rows = entries.filter((entry) => entry[mask]);
  return rows.length
    ? sql`(CASE ${sql.join(
        rows.map((entry) => sql`WHEN ${eventTypes(entry.rule)} THEN ${entry[mask]!}`),
        sql` `,
      )} ELSE false END)`
    : sql`false`;
}

/**
 * 脱敏规则的行实际展示的字段：身份完整版用 fullFields，脱敏版用 fields 再去掉 byAction；看不到逐份答案的行
 * （DEC-358②）再去掉答案字段。两项列缺省按脱敏处理。
 */
function maskedFields(entry: ResolvedRule, action: string | null | undefined, row: RowMasks | undefined) {
  const rule = entry.rule.desensitize!;
  const full = row?.withheld === false;
  const drop = new Set([
    ...((!full && action && rule.byAction?.[action]) || []),
    ...(row?.answersWithheld === false ? [] : (rule.answers?.fields ?? [])),
  ]);
  const base = full ? entry.fullFields : entry.fields;
  if (!drop.size) return base;
  return new Set([...(base ?? entry.allFields ?? [])].filter((field) => !drop.has(field)));
}

/**
 * 脱敏规则的字段筛选与“至少一个可见字段变化”按行取同一字段集合（第 4 轮审查 P3-1：完整版行按 fullFields 筛）：
 * 按身份完整 / 脱敏 × 答案可见 / 不可见 × byAction 动作逐支展开。
 */
function entryFieldScope(entry: ResolvedRule, field: string | undefined): SQL {
  return entry.withheld ? maskedFieldScope(entry, field) : fieldScope(entry.fields, field);
}

function maskedFieldScope(entry: ResolvedRule, field: string | undefined): SQL {
  const scope = (action: string | undefined, withheld: boolean, answersWithheld: boolean) =>
    fieldScope(maskedFields(entry, action, { withheld, answersWithheld }), field);
  const answers = entry.answersWithheld ?? sql`true`;
  const action = sql`${sql.identifier(EVENT)}.action`;
  const byAction = Object.keys(entry.rule.desensitize!.byAction ?? {}).flatMap((name) => [
    sql`WHEN ${action} = ${name} AND ${answers} THEN ${scope(name, true, true)}`,
    sql`WHEN ${action} = ${name} THEN ${scope(name, true, false)}`,
  ]);
  return sql`(CASE WHEN NOT ${entry.withheld!} AND NOT ${answers} THEN ${scope(undefined, false, false)}
    WHEN NOT ${entry.withheld!} THEN ${scope(undefined, false, true)}
    ${sql.join(byAction, sql` `)}
    WHEN ${answers} THEN ${scope(undefined, true, true)}
    ELSE ${scope(undefined, true, false)} END)`;
}

function orgAdjustmentCount(run: ResolvedRule, viewer: Viewer): SQL {
  const children = orgAdjustmentChildren(run.scope, rowOf(EVENT), viewer, run.inputs.objectFields);
  return sql`(CASE WHEN audit_events.object_type='org-adjustment-run'
    THEN (SELECT count(*)::int FROM (${children}) visible_child) END)`;
}

/** 序码重算汇总里查看人可见的逐人序码日志条数（第四轮 N4）。 */
function orderRunCount(run: ResolvedRule, viewer: Viewer): SQL {
  const children = orderCodeChildren(run.scope, rowOf(EVENT), viewer, run.inputs.objectFields);
  return sql`(CASE WHEN ${sql.identifier(EVENT)}.object_type = 'personnel-order-run'
    THEN (SELECT count(*)::int FROM (${children}) visible_child) END)`;
}

/** 对象查看字段加上规则的协议键；undefined（不限）保持不限。 */
function withProtocol(fields: ReadonlySet<string> | undefined, protocol: readonly string[] | undefined) {
  return fields === undefined || !protocol?.length ? fields : new Set([...fields, ...protocol]);
}

/**
 * 逐行脱敏的规则（DEC-340③ / DEC-355②）：fields（筛选与脱敏行的展示）去掉 hidden，不限字段时以对象全部字段为底；
 * fullFields 给能看完整版的行；withheld 是逐行谓词（行所在活动不在 fullResolve 的活动里）；answersWithheld 同理按
 * answers.resolve（DEC-358②），没有 answers 规则时一律 true（maskedFields 不去掉任何字段）。
 */
async function desensitized(deps: Deps, ctx: TenantContext, rule: Rule, fields: ReadonlySet<string> | undefined) {
  if (!rule.desensitize) return { fields };
  const hidden = new Set(rule.desensitize.hidden);
  const all = fields ?? new Set(OBJECT_FIELDS.get(rule.objectCode) ?? []);
  const full = rule.desensitize.fullResolve ? await rule.desensitize.fullResolve(deps, ctx) : null;
  const cards = rule.desensitize.answers ? await rule.desensitize.answers.resolve(deps, ctx) : null;
  const activity = sql`COALESCE(${sql.identifier(EVENT)}.after->>'activityId', '')`;
  return {
    fields: new Set([...all].filter((field) => !hidden.has(field))),
    fullFields: fields,
    allFields: all,
    withheld: full ? sql`(${activity} NOT IN (${full}))` : sql`true`,
    answersWithheld: cards ? sql`(${activity} NOT IN (${cards}))` : sql`true`,
  };
}

async function resolveRule(deps: Deps, ctx: TenantContext, rule: Rule): Promise<ResolvedRule | undefined> {
  if (rule.authorize && !(await rule.authorize(deps, ctx))) return undefined;
  const fixed = rule.fixedFields ? new Set(rule.fixedFields) : undefined;
  // 与业务接口 objectContext 同一开关：没有该对象的查看权限，审计里也看不到（第三轮 P1-3）
  const canView = () => deps.authorize({ ...ctx, action: 'object.view', resource: rule.objectCode, fields: [] });
  if (rule.resolve) {
    if (rule.objectPermission && !(await canView())) return undefined;
    const resolved = await rule.resolve(deps, ctx);
    if (!resolved) return undefined;
    const { extra, roots } = 'extra' in resolved ? resolved : { extra: resolved, roots: undefined };
    const scope = { all: false, hasDataPermission: true } as ModuleScope;
    const objectFields = rule.objectPermission ? await getModuleViewableFields(deps, ctx, rule.objectCode) : undefined;
    const fields = rule.dynamicFields
      ? await rule.dynamicFields(deps, ctx, objectFields)
      : (fixed ?? withProtocol(objectFields, rule.protocol));
    const inputs = { extra, objectFields, ...(roots ? { roots } : {}) };
    if (rule.types.includes('survey360-person'))
      return { rule, scope, inputs, fields: survey360PersonAuditFields(fields) };
    return { rule, scope, inputs, ...(await desensitized(deps, ctx, rule, fields)) };
  }
  if (!(await canView())) return undefined;
  const scope = await resolveModuleScope(deps, ctx, undefined, rule.objectCode, undefined, rule.view);
  const objectFields = linkedViewable(rule.objectCode, await getModuleViewableFields(deps, ctx, rule.objectCode));
  const linkage = rule.types.includes(TRANSFER_LINKAGE)
    ? await resolveLinkageAudit(deps, ctx, scope, objectFields)
    : undefined;
  return {
    rule,
    scope,
    inputs: { extra: null, objectFields },
    fields:
      rule.types.includes('establishment-capacity') && objectFields
        ? new CapacityAuditFields(objectFields)
        : rule.objectCode === IDP_OBJECTS.goal.code
          ? await idpGoalFields(deps, ctx, objectFields)
          : rule.objectCode === EVALUATION_OBJECTS.reviewGroup.code
            ? await reviewGroupFields(deps, ctx, objectFields)
            : (fixed ?? withProtocol(objectFields, rule.protocol)),
    ...(linkage ? { linkage } : {}),
  };
}

/**
 * 发展目标快照嵌套的任务与目标回顾按各自对象的查看权与字段裁剪（R2-2）；全部字段可见且子对象不受限时不包装。
 */
async function idpGoalFields(
  deps: Deps,
  ctx: TenantContext,
  goalFields: ReadonlySet<string> | undefined,
): Promise<ReadonlySet<string> | undefined> {
  const children: Record<string, ReadonlySet<string> | undefined | null> = {};
  for (const [key, object] of [
    ['tasks', IDP_OBJECTS.task],
    ['reviews', IDP_OBJECTS.goalReview],
  ] as const) {
    const canView = await deps.authorize({ ...ctx, action: 'object.view', resource: object.code, fields: [] });
    children[key] = canView ? await getModuleViewableFields(deps, ctx, object.code) : null;
  }
  if (goalFields === undefined && Object.values(children).every((child) => child === undefined)) return undefined;
  const all = IDP_OBJECTS.goal.fields.map((field) => field.code);
  return new NestedAuditFields(goalFields ?? all, children as NestedChildren);
}

/**
 * 评审组快照嵌套的成员（R3-T02 B3，设计 §8、§5.1）：成员条目只含员工 ID、当时姓名（业务事务内冻结）与组长标记。读取时
 * 姓名按查看人**当前**的员工信息对象查看权与姓名字段权裁剪（DEC-197）：DEC-331① / DEC-339② 允许范围外成员显示姓名，
 * 但不豁免姓名字段权限，与业务详情的成员呈现（person-refs.ts）同口径；列表差异、详情前后值、快照共用这一份可见集合。
 */
async function reviewGroupFields(
  deps: Deps,
  ctx: TenantContext,
  groupFields: ReadonlySet<string> | undefined,
): Promise<ReadonlySet<string> | undefined> {
  const canViewEmployees = await deps.authorize({
    ...ctx,
    action: 'object.view',
    resource: PERSONNEL_OBJECT,
    fields: [],
  });
  const employeeFields = canViewEmployees ? await getModuleViewableFields(deps, ctx, PERSONNEL_OBJECT) : undefined;
  const showsName = canViewEmployees && (employeeFields === undefined || employeeFields.has('name'));
  if (showsName && groupFields === undefined) return undefined;
  const member = ['employeeId', 'isLeader', ...(showsName ? ['employeeName'] : [])];
  const all = EVALUATION_OBJECTS.reviewGroup.fields.map((field) => field.code);
  return new NestedAuditFields(groupFields ?? all, { members: new Set(member) } as NestedChildren);
}

interface ResolvedConfig {
  readonly match: SQL;
  readonly fields: ReadonlySet<string> | undefined;
}

const configKey = (objectType: string, action?: string | null) =>
  action && CONFIG_FIELDS_BY_ACTION[action] ? `action:${action}` : `type:${objectType}`;

function isConfigLog(objectType: string, action?: string | null): boolean {
  return (
    AUDIT_CONFIG_OBJECT_TYPES.has(objectType) || (!!action && !!AUDIT_CONFIG_ACTIONS[objectType]?.includes(action))
  );
}

/** 解析本租户出现过的配置对象的字段权限（按对象类型或动作）。 */
async function resolveConfigFields(deps: Deps, ctx: TenantContext, present: readonly string[]) {
  const resolved = new Map<string, ResolvedConfig>();
  const t = sql.identifier(EVENT);
  const fieldsFor = async (config: ConfigFields) => {
    if (config.fixed) return new Set(config.fixed);
    const viewable = await getModuleViewableFields(deps, ctx, config.code!);
    if (config.derive) return config.derive(viewable);
    if (viewable === undefined) return undefined;
    const presets = config.presets ? [...viewable].map((code) => `preset:${code}`) : [];
    return new Set([...viewable, ...presets, ...(config.protocol ?? [])]);
  };
  for (const [objectType, config] of Object.entries(CONFIG_FIELDS_BY_TYPE)) {
    if (!present.includes(objectType)) continue;
    resolved.set(`type:${objectType}`, {
      match: sql`${t}.object_type = ${objectType}`,
      fields: await fieldsFor(config),
    });
  }
  for (const [action, config] of Object.entries(CONFIG_FIELDS_BY_ACTION)) {
    const objectType = Object.entries(AUDIT_CONFIG_ACTIONS).find(([, actions]) => actions.includes(action))?.[0];
    if (objectType && !present.includes(objectType)) continue;
    resolved.set(`action:${action}`, { match: sql`${t}.action = ${action}`, fields: await fieldsFor(config) });
  }
  return resolved;
}

function rowOf(table: string): Row {
  const column = (name: string) => sql`${sql.identifier(table)}.${sql.identifier(name)}`;
  return {
    objectId: sql`COALESCE(${column('object_id')}, '')`,
    employee: column('scope_employee_id'),
    org: column('scope_org_id'),
    before: table === EVENT ? column('before') : sql`NULL::jsonb`,
    after: table === EVENT ? column('after') : sql`NULL::jsonb`,
    commandId: column('command_id'),
    actor: table === TASK ? column('actor_user_id') : null,
  };
}

/** 逐行归属；行里没有的取任务顶层归属（单人任务的顶层员工即每行的员工，PR #75 第五轮）。 */
function itemRow(): Row {
  const task = (name: string) => sql`${sql.identifier(TASK)}.${sql.identifier(name)}`;
  return {
    objectId: sql`COALESCE(item->>'objectId', '')`,
    employee: sql`COALESCE(NULLIF(item->>'employeeId', '')::uuid, ${task('scope_employee_id')})`,
    org: sql`COALESCE(NULLIF(item->>'orgId', '')::uuid, ${task('scope_org_id')})`,
    before: sql`NULL::jsonb`,
    after: sql`NULL::jsonb`,
    commandId: sql`${sql.identifier(TASK)}.command_id`,
    actor: sql`${sql.identifier(TASK)}.actor_user_id`,
  };
}

const hasItems = () => {
  const items = sql`${sql.identifier(TASK)}.items`;
  return sql`(jsonb_typeof(${items}) = 'array' AND jsonb_array_length(${items}) > 0)`;
};

/** 数据变更日志按对象类型匹配规则；与配置共用对象类型的写入（合同主数据）按动作排除。 */
function eventTypes(rule: Rule): SQL {
  const table = sql.identifier(EVENT);
  const configActions = rule.types.flatMap((type) => AUDIT_CONFIG_ACTIONS[type] ?? []);
  const types = sql`${table}.object_type = ANY(${textArray(rule.types)})`;
  return configActions.length ? sql`(${types} AND ${table}.action <> ALL(${textArray(configActions)}))` : types;
}

function configTypes(table: string): SQL {
  return sql`${sql.identifier(table)}.object_type = ANY(${textArray([...AUDIT_CONFIG_OBJECT_TYPES])})`;
}

/**
 * DEC-203：配置类日志持日志审计即可见（不要求至少一个可见字段——没有字段权限的查看人看到操作记录本身）；
 * 字段筛选仍只匹配该配置对象可见的字段，不能借此探测隐藏字段（第四轮 N1）。
 */
function configPredicate(config: ReadonlyMap<string, ResolvedConfig>, field: string | undefined): SQL {
  const t = sql.identifier(EVENT);
  const actions = Object.entries(AUDIT_CONFIG_ACTIONS).map(
    ([type, list]) => sql`(${t}.object_type = ${type} AND ${t}.action = ANY(${textArray(list)}))`,
  );
  const isConfig = sql`(${sql.join([configTypes(EVENT), ...actions], sql` OR `)})`;
  if (field === undefined) return isConfig;
  const hidden = [...config.values()]
    .filter((entry) => entry.fields !== undefined && !fieldVisible(entry.fields, field))
    .map((entry) => entry.match);
  return hidden.length ? sql`(${isConfig} AND NOT (${sql.join(hidden, sql` OR `)}))` : isConfig;
}

/** 至少一个可见字段发生变化；带字段筛选时该字段本身也必须可见。 */
function fieldScope(fields: ReadonlySet<string> | undefined, field: string | undefined): SQL {
  if (fields === undefined) return sql`true`;
  if (field !== undefined && !fieldVisible(fields, field)) return sql`false`;
  // 派生引用字段须对同一条差异联合校验精确路径与筛选字段，不能借隐藏的 superior.name 匹配顶层 name。
  if (field !== undefined && fields instanceof ExactAuditFields)
    return sql`EXISTS (SELECT 1 FROM jsonb_array_elements(audit_events.changes) c
      WHERE c->>'field' = ANY(${textArray([...fields])})
        AND (c->>'field'=${field} OR right(c->>'field',${field.length + 1})=${`.${field}`}))`;
  if (field !== undefined && fields instanceof CapacityAuditFields)
    return sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${capacityAuditChanges(fields, sql`audit_events.changes`)}) c
      WHERE c->>'field'=${field} OR right(c->>'field',${field.length + 1})=${`.${field}`})`;
  return changedVisible(EVENT, fields);
}

/** 该日志（表或别名）至少有一个字段变化在可见字段内。 */
function changedVisible(table: string, fields: ReadonlySet<string> | undefined): SQL {
  if (fields === undefined) return sql`true`;
  if (fields instanceof ExactAuditFields)
    return sql`EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(${sql.identifier(table)}.changes, '[]'::jsonb)) c
      WHERE c->>'field' = ANY(${textArray([...fields])}))`;
  const changes =
    fields instanceof CapacityAuditFields
      ? capacityAuditChanges(fields, sql`${sql.identifier(table)}.changes`)
      : sql`${sql.identifier(table)}.changes`;
  return sql`EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(${changes}, '[]'::jsonb))
      visible_change
    WHERE (CASE WHEN visible_change->>'field' LIKE 'customFields.%'
      THEN 'custom:' || substr(visible_change->>'field', 14)
      ELSE regexp_replace(visible_change->>'field', '^.*\\.', '') END) = ANY(${textArray([...fields])})
      OR visible_change->>'field' = ANY(${textArray([...fields])}))`;
}

/** 字段可见：按字段编码（路径末段）判断，或可见集合里登记了完整路径（如 changed.permission_admins）。 */
function fieldVisible(fields: ReadonlySet<string>, path: string): boolean {
  return fields.has(path) || (!(fields instanceof ExactAuditFields) && fields.has(auditFieldCode(path)));
}

/** 本租户日志里出现过的对象类型（松散索引扫描，按 (tenant_id, object_type) 索引逐个跳读）。 */
async function objectTypesIn(tx: Tx, tenantId: string): Promise<string[]> {
  const found = new Set<string>();
  for (const table of [EVENT, TASK]) {
    const name = sql.identifier(table);
    const result = await tx.execute(sql`WITH RECURSIVE found AS (
        (SELECT object_type FROM ${name} WHERE tenant_id = ${tenantId} ORDER BY object_type LIMIT 1)
        UNION ALL
        SELECT (SELECT n.object_type FROM ${name} n WHERE n.tenant_id = ${tenantId}
                 AND n.object_type > found.object_type ORDER BY n.object_type LIMIT 1)
          FROM found WHERE found.object_type IS NOT NULL
      ) SELECT object_type FROM found WHERE object_type IS NOT NULL`);
    const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as { object_type: string }[];
    for (const row of rows) found.add(row.object_type);
  }
  return [...found].sort();
}

function textArray(values: readonly string[]): SQL {
  return sql`${`{${values.map(quote).join(',')}}`}::text[]`;
}

function quote(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** 差异只留可见字段。 */
export function visibleChanges(
  changes: readonly AuditFieldChange[],
  fields: ReadonlySet<string> | undefined,
): AuditFieldChange[] {
  if (fields === undefined) return [...changes];
  const visible = changes.filter((change) => fieldVisible(fields, change.field));
  return fields instanceof NestedAuditFields ? visibleNestedChanges(visible, fields) : visible;
}

/** 前后值 / 快照只留可见字段；嵌套的 fields / customFields 等容器逐层裁剪，空容器去掉。 */
export function visibleValue(value: unknown, fields: ReadonlySet<string> | undefined, prefix = ''): unknown {
  if (fields === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const kept: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    // 计算规则的 hints 是结构固定的协议值（order / blocked / cycles / warnings / others），已在来源裁剪里按查看人投影过
    // （calcRuleSources，契约 §5.2）；它随 hints 列的查看权整体保留或去掉，不能当普通嵌套对象逐键按字段裁剪
    if (!prefix && key === 'hints' && inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
      if (fieldVisible(fields, path)) kept[key] = inner;
      continue;
    }
    if (
      inner !== null &&
      typeof inner === 'object' &&
      !Array.isArray(inner) &&
      (!prefix || fields instanceof ExactAuditFields)
    ) {
      const nested = visibleValue(inner, fields, path) as Record<string, unknown>;
      if (Object.keys(nested).length) kept[key] = nested;
    } else if (fields instanceof NestedAuditFields && !prefix && key in fields.children) {
      const nested = fieldVisible(fields, path) ? visibleNested(fields, key, inner) : undefined;
      if (nested !== undefined) kept[key] = nested;
    } else if (fieldVisible(fields, path)) {
      kept[key] =
        fields instanceof CapacityAuditFields && key === 'subdivisions' ? visibleCapacityParts(inner, fields) : inner;
    }
  }
  return kept;
}

/**
 * 操作日志附件（F-489 第 1 轮 P2-1）：统计报表导出日志的附件是导出时的文件名与筛选条件（F-482），审计页只展示
 * “谁在何时导出了哪张报表”，附件内容不返回；其它类型的附件保持原样。导出侧的审计存储不动。
 */
const ATTACHMENT_WITHHELD_TYPES: ReadonlySet<string> = new Set([HR_MOVEMENT_REPORT_OBJECT, HR_STRUCTURE_REPORT_OBJECT]);

export function visibleAttachment(objectType: string, attachment: unknown): unknown {
  return ATTACHMENT_WITHHELD_TYPES.has(objectType) ? null : attachment;
}

/**
 * 任务错误报告：行号、错误码、原因是任务协议信息；出错字段的编码（field）按该字段的查看权限保留，
 * 其余（来源编码、编码等）按字段权限裁剪；只保留可见行（rows 为 undefined 表示不按行裁剪）。
 */
export function visibleErrorReport(
  report: unknown,
  fields: ReadonlySet<string> | undefined,
  rows?: ReadonlySet<number>,
): unknown {
  if (!Array.isArray(report)) return report;
  const inRows = (entry: unknown) =>
    rows === undefined ||
    (typeof (entry as { rowIndex?: unknown })?.rowIndex === 'number' &&
      rows.has((entry as { rowIndex: number }).rowIndex));
  const kept = report.filter(inRows);
  if (fields === undefined) return kept;
  const protocol = new Set(['rowIndex', 'errorCode', 'reason']);
  return kept.map((entry) =>
    entry && typeof entry === 'object'
      ? Object.fromEntries(
          Object.entries(entry as Record<string, unknown>).filter(
            ([key, value]) =>
              protocol.has(key) ||
              (key === 'field' ? typeof value === 'string' && fieldVisible(fields, value) : fields.has(key)),
          ),
        )
      : entry,
  );
}
