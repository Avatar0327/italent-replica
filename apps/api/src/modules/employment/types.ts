import type { Tx } from '@italent/db';
import type { EstablishmentGroupCollector } from '../establishment/group-collector.js';
import type { CapacityScopeChecks } from '../establishment/store.js';
import type { Authorizer } from '../../authorization.js';
import type { resolveModuleScope } from '../permission/module-access.js';
import type { EmployeeStatusCode, EmployType, EntryStatusCode } from '@italent/domain';
import type { ActivationSummary } from './activation-store.js';
export const BUSINESS_KINDS = [
  'hire',
  'rehire',
  'retire_rehire',
  'regularization',
  'transfer',
  'org_adjustment',
  'leave',
  'retirement',
  'intern_regularization',
] as const;
export type BusinessKind = (typeof BUSINESS_KINDS)[number];
/**
 * 变动类型（原站与业务类型、异动类型并列，W-416）。只由系统写入：职位变更同步直线经理记“职位调整”
 * （`19` §3.1，F-006）；实习转正记“实习转正”（BE-6a，R2f B41）；结束实习记“实习结束”（BE-6b，R2d B41）。
 * 组织调整单执行时联动追加记“组织调整”（R2-T08 §7.5，BE-11b）；直接改组织联动仍为空值。
 * 职责转交菜单转交下属记“数据调整”（`30` DT-R7 / AC-DT-04，R2-T09a）。其他业务与存量记录没有原站依据，保持空值。
 */
export const CHANGE_TYPES = [
  'position_adjustment',
  'intern_regularization',
  'intern_end',
  'org_adjustment',
  'data_adjustment',
] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];
/**
 * disapproved：审批沿「不同意」流转到结束，申请办结、不生效（F-003 第二轮，DEC-144）。
 * voided：HR 撤销未审批完成的申请，作废、不生效，只能删除（R1-T11，AC-TRF-07）。
 */
export type EmploymentState =
  'draft' | 'in_review' | 'approved' | 'rejected' | 'disapproved' | 'voided' | 'effective' | 'deleted';
export type { EmployType } from '@italent/domain';
export type CustomValue = string | number | boolean | null;
export type CustomFields = Readonly<Record<string, CustomValue>>;
export type FormId = string;

export const PRESET_FIELD_NAMES = [
  'departmentId',
  'positionId',
  'postId',
  'levelId',
  'gradeId',
  'place',
  'placeRegionCode',
  'directManagerId',
  'dottedManagerId',
  'employmentType',
  'employmentSource',
  'workYearCompanyBefore',
  'employmentForm',
  'sequenceId',
  'professionalLineId',
  'isKeyPerson',
  'dimension1',
  'dimension2',
  'dimension3',
  'dimension4',
  'dimension5',
  'jobNumber',
  'remarks',
  'isDepartmentHead',
  'isStoreManager',
  'addedSubordinateIds',
  'employType',
] as const;
export type PresetField = (typeof PRESET_FIELD_NAMES)[number];

export interface PresetFields {
  readonly departmentId: string | null;
  readonly positionId: string | null;
  readonly postId: string | null;
  readonly levelId: string | null;
  readonly gradeId: string | null;
  readonly place: string | null;
  readonly placeRegionCode: string | null;
  readonly directManagerId: string | null;
  readonly dottedManagerId: string | null;
  readonly employmentType: string | null;
  readonly employmentSource: string | null;
  /** 原站 WorkYearCompanyBefore（DEC-793）：年，2 位小数，非负，默认 0。 */
  readonly workYearCompanyBefore: number;
  readonly employmentForm: string | null;
  readonly sequenceId: string | null;
  readonly professionalLineId: string | null;
  readonly isKeyPerson: boolean | null;
  readonly dimension1: string | null;
  readonly dimension2: string | null;
  readonly dimension3: string | null;
  readonly dimension4: string | null;
  readonly dimension5: string | null;
  readonly jobNumber: string | null;
  readonly remarks: string | null;
  readonly isDepartmentHead: boolean | null;
  readonly isStoreManager: boolean | null;
  readonly addedSubordinateIds: readonly string[] | null;
  readonly employType: EmployType | null;
}

export function emptyPresetFields(): PresetFields {
  return Object.fromEntries(
    PRESET_FIELD_NAMES.map((field) => [field, field === 'workYearCompanyBefore' ? 0 : null]),
  ) as unknown as PresetFields;
}

export type EmploymentScope = Awaited<ReturnType<typeof resolveModuleScope>>;

export interface EmploymentContext {
  /** Offer 联动在入职来源事件前取得两来源签署锁，使用发事件时的实际保存点。 */
  readonly lockLinkedSignatures?: (tx: Tx) => Promise<void>;
  readonly tenantName?: string;
  /** 本人自助路由重验账号绑定后设置；仅用于同表单的字段权限继承策略。 */
  readonly selfServiceEmployeeId?: string;
  /** DEC-790：只由本人申请入口设置，用专属字段载体授权。 */
  readonly selfApplicationKind?: 'exit' | 'partTime';
  readonly managerTransfer?: boolean;
  readonly scope?: EmploymentScope;
  readonly scopeEmployeeId?: string;
  readonly scopeEmployeeCreatorId?: string | null;
  readonly authorize?: Authorizer;
  readonly reportingDisclosureAuthorize?: Authorizer;
  readonly objectCode?: string;
  readonly trustedScopeBypass?: boolean;
  /**
   * 纯经理的参照检查被延后到业务写范围复核之后时，记待检的修改（只由 transferBusinessContext 设置、
   * requirePendingManagerReferences 消费；每次 transferBusinessContext 都重写，不跨判定沿用）。
   */
  readonly pendingManagerReferences?: EmploymentBusinessPatch;
  /** Switch 31：仅经调动入口重验源员工后授予指定目标，不能用于任意员工或向后更新。 */
  readonly transferTarget?: {
    readonly employeeId: string;
    readonly departmentId: string | null;
    readonly businessId?: string;
  };
  readonly tenantId: string;
  readonly userId: string;
  readonly timezone: string;
  readonly now: Date;
  readonly commandId: string;
  readonly expectedRevision: number;
  /**
   * 离职门禁的可信端口（R2-T03 §4A）：只能由服务端内部构造（测试造数 / R2-T04 退休），HTTP 与审批路径不可达；
   * 带它的离职创建不经门禁，保持 main 的创建与落地行为，且不写离职扩展行。
   * 'import'（F-139a，设计 §4.3）：历史离职导入服务专用——入职与离职两条业务都带它；离职先存 approved，由导入服务落地。
   */
  readonly trustedExit?: 'seed' | 'retirement' | 'import';
  /** 非保存当时落地（定时生效、HR 重试、审批通过）：迟到执行按实际执行日对齐联动（DEC-186 / DEC-195②）。 */
  readonly deferredExecution?: boolean;
  /** 系统代发（BE-15a 自动转正，R2e7）：userId 是规则配置的发起人，审批发起日志标“系统代发”。 */
  readonly systemProxy?: boolean;
  /** 组织调整执行器调用时带本单 ID，本单的暂停行不拦本单写入（R2-T08 §7.6）。 */
  readonly orgAdjustmentId?: string;
  /** 组织调整执行组只在调出侧需要查上级编制时解析申请人的范围。 */
  readonly carriedAncestorScope?: () => Promise<CapacityScopeChecks>;
  /** 组织调整执行组的编制收集器（§5.8）：带它时携带编制不逐条校验层级约束，写过的对象登记到组里，提交前统一校验。 */
  readonly orgAdjustmentGroup?: EstablishmentGroupCollector;
  /**
   * 交互保存入口的超编确认（F-026，AC-EST-02）：只由 HTTP 保存路由设置。带它时非严格控编超编先 409
   * CONFIRMATION_REQUIRED（整单回滚），客户端带 confirmed 重提放行；严格控编照旧拒绝。
   * 不带它（定时生效、审批通过、导入、批量、内部联动）保持原口径：只拒绝严格控编超编，不要求确认。
   */
  readonly establishmentConfirmation?: { readonly confirmed: boolean };
}

export interface EmploymentBusinessInput {
  readonly kind: BusinessKind;
  readonly mode: 'direct' | 'application';
  readonly effectiveDate?: string;
  readonly lastWorkDate?: string | null;
  readonly formId?: FormId;
  readonly fields?: Partial<PresetFields>;
  readonly customFields?: CustomFields;
}

export interface NormalizedEmploymentInput extends EmploymentBusinessInput {
  readonly effectiveDate: string;
  readonly lastWorkDate: string | null;
  readonly formId: FormId;
  readonly fields: Partial<PresetFields>;
  readonly customFields: CustomFields;
}

export interface EmploymentBusinessPatch {
  readonly pendingTransferAck?: string;
  readonly confirmed?: boolean;
  readonly effectiveDate?: string;
  readonly lastWorkDate?: string | null;
  readonly fields?: Partial<PresetFields>;
  readonly customFields?: CustomFields;
}

export interface EmploymentRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly employeeId: string;
  readonly revision: number;
  readonly staffId: string;
  readonly entryDate: string;
  /** DEC-797：实习转正开出的周期上保存的原实习开始日；其余周期为 null。 */
  readonly traineeStartDate: string | null;
  readonly serviceType: string;
  readonly kind: BusinessKind;
  readonly changeType: ChangeType | null;
  readonly effectiveDate: string;
  readonly stopDate: string;
  readonly previousRecordId: string | null;
  readonly fields: PresetFields;
  readonly customFields: CustomFields;
  /** F-022：本版本的人员状态 / 入职状态（只经业务流转写入，15 §9）。 */
  readonly employeeStatus: EmployeeStatusCode;
  readonly entryStatus: EntryStatusCode | null;
  readonly isCurrent: boolean;
  readonly isLatest: boolean;
  readonly status: 'effective';
  readonly isInserted: boolean;
  readonly before?: { readonly fields: PresetFields; readonly customFields: CustomFields } | null;
}

export interface EmploymentBusiness {
  readonly id: string;
  readonly employeeId: string;
  readonly revision: number;
  readonly employeeRevision: number;
  readonly status: EmploymentState;
  readonly kind: BusinessKind;
  readonly changeType: ChangeType | null;
  readonly mode: 'direct' | 'application';
  readonly formId: FormId;
  readonly effectiveDate: string;
  /** F-306：本单最新试用期版本，与 revision 同一 SQL 快照；HTTP 响应仍按当前字段权限裁剪。 */
  readonly probation: boolean;
  readonly probationMonths: number | null;
  readonly probationEndDate: string | null;
  readonly fields: PresetFields;
  readonly customFields: CustomFields;
  readonly employeeStatus: EmployeeStatusCode;
  readonly entryStatus: EntryStatusCode | null;
  readonly record: EmploymentRecord | null;
  /** R1-T08 生效结果（DEC-052 / DEC-112）：审批通过的申请与经定时任务 / 重试生效的业务才有。 */
  readonly activation: ActivationSummary | null;
  /** F-347 b：转正单才有，试用结果编码与保存时的字典名称（历史行无名称快照时取当前名称）。 */
  readonly probationResult?: string | null;
  readonly probationResultName?: string | null;
}

export interface PageQuery {
  readonly limit: number;
  readonly offset: number;
}
