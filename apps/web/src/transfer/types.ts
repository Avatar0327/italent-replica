import type { CustomFieldOption } from '@italent/domain';
export type FieldValue = string | number | boolean | readonly string[] | null;
export type FieldValues = Readonly<Record<string, FieldValue>>;
export type FieldMode = 'editable' | 'readonly' | 'hidden' | 'absent';
export interface Choice {
  readonly id: string;
  readonly name: string;
}
/** 调动联动“变更的合同”候选：无权查看合同编号时 name 为 null（PR #74 第三轮 P2-2）。 */
export interface ContractChoice {
  readonly id: string;
  readonly name: string | null;
  /** 原合同生效日期（租户本地日期，F-504 确认框用）；读不到或无权查看时缺省。 */
  readonly effectiveDate?: string;
}
export interface EmployeeChoice extends Choice {
  readonly code: string | null;
  readonly revision: number;
}
export interface TransferCatalog {
  readonly viewableFields?: readonly string[];
  readonly editableFields?: readonly string[];
  readonly today?: string;
  readonly types: readonly { code: string; name: string; formId: string }[];
  readonly reasons: readonly { code: string; name: string; transferTypeCode: string | null }[];
}
export interface TransferPreview {
  positionCleared?: boolean;
  readonly basicFieldModes?: Readonly<Record<'effectiveDate' | 'reasonCode', FieldMode>>;
  readonly requiredFieldsUnavailable?: boolean;
  readonly form: {
    readonly id: string;
    readonly name: string;
    readonly isStandard: boolean;
    readonly excludedAutofillFields: readonly string[];
    readonly fieldModes: Readonly<Record<string, FieldMode>>;
    readonly customFields: readonly {
      id: string;
      name: string;
      valueType: string;
      options?: readonly CustomFieldOption[];
    }[];
  };
  readonly fields: FieldValues;
  readonly customFields: FieldValues;
  readonly before: { fields: FieldValues; customFields: FieldValues } | null;
  /** 联动“转交部门负责人”的原部门（服务端按读者范围授权后给出，不随 `before` 被受限读者清空）。 */
  readonly sourceDepartmentId?: string | null;
  readonly employeeRevision: number;
  readonly allowDirectTransfer: boolean;
  readonly allowedActions?: { application: boolean; directList: boolean; directRow: boolean };
}
export interface TransferFormModel {
  readonly initiator?: 'hr' | 'employee' | 'manager';
  readonly employees: readonly EmployeeChoice[];
  readonly departments: readonly Choice[];
  readonly beforeReferences?: Readonly<Record<string, readonly Choice[]>>;
  readonly references?: Readonly<Record<string, readonly Choice[]>>;
  readonly catalog: TransferCatalog;
  readonly employeeId: string;
  readonly effectiveDate: string;
  readonly transferTypeCode: string;
  readonly reasonCode: string;
  readonly withEstablishment?: boolean;
  readonly fields: FieldValues;
  readonly customFields: FieldValues;
  readonly preview: TransferPreview | null;
  readonly provinceBaseline?: FieldValue | undefined;
  /** HR 入口的联动草稿；本人申请没有联动区块。 */
  readonly linkage?: LinkageDraft;
  /** 可变更的合同（该员工当前有效、操作人可见）。 */
  readonly contracts?: readonly ContractChoice[];
  /**
   * F-153：带出的暂存无法确定异动类型（暂存时未记下、与单据表单不符，或该日期的目录里已没有）时为 true：
   * 类型留空，等用户重新选择后再预览、回填；在此之前不能暂存或提交（#350 第 1 轮 P2-1）。
   */
  readonly typeConfirmation?: boolean;
  /** F-474-8c-3：带出的暂存单（原值接口按单号取，AC-INS-02）；换人或清除后不再适用。 */
  readonly draftOf?: { readonly employeeId: string; readonly id: string };
  /** F-153：已带出、等对应预览到达后回填的暂存字段（DEC-511）。 */
  readonly pendingDraft?: {
    readonly employeeId: string;
    readonly fields: FieldValues;
    readonly customFields: FieldValues;
  };
}
export type TransferAction = 'draft' | 'submit' | 'direct';
export interface TransferFormProps {
  readonly submitOnly?: boolean;
  readonly model: TransferFormModel;
  readonly busy?: boolean;
  readonly actionsDisabled?: boolean;
  readonly onSelection?: (
    field: 'employeeId' | 'effectiveDate' | 'transferTypeCode' | 'reasonCode',
    value: string,
  ) => void;
  readonly onField?: (source: 'preset' | 'custom', code: string, value: FieldValue) => void;
  readonly onAction?: (action: TransferAction) => void;
  readonly onReferenceQuery?: (code: string, name: string, page: number) => Promise<void>;
  readonly onWithEstablishment?: (value: boolean) => void;
  readonly onLinkage?: (patch: Partial<LinkageDraft>) => void;
}
export interface TransferBusiness {
  readonly fields?: FieldValues;
  readonly customFields?: FieldValues;
  readonly effectiveDate?: string;
  readonly id: string;
  readonly revision: number;
  readonly employeeRevision: number;
  readonly status: string;
}

/** R1-T10 调动联动的表单草稿（`13` §7：是否变更合同、调整薪资、试岗、交接人；`08` §4：转交职责）。 */
export interface LinkageDraft {
  readonly changeContract: boolean;
  readonly contractTargetId: string;
  readonly contractFields: Readonly<Record<string, string | number | null>>;
  readonly adjustSalary: boolean;
  readonly onTrialMonths: number | null;
  readonly onTrialStartDate: string;
  readonly handoverPersonId: string;
  readonly dutyReceiverId: string;
  readonly dutySubordinateIds: readonly string[];
  readonly transferDepartmentHead: boolean;
  /** F-474-8c-3 调整后社保三项（设计 F-474-8b §5）：未填时不带键，空串等同未填。 */
  readonly adjustedInsuranceRegionCode?: string;
  readonly adjustedInsurancePlanId?: string;
  readonly adjustedInsuranceCompanyId?: string;
  /** F-481 §3.1：发起电子文件签署，无默认（未选 = 否）；只在变更合同时提交。 */
  readonly electronicSignature?: boolean;
  readonly esignTemplateIds?: readonly string[];
}
export type InsuranceAdjustKey =
  'adjustedInsuranceRegionCode' | 'adjustedInsurancePlanId' | 'adjustedInsuranceCompanyId';
export interface LinkageItemView {
  readonly id: string;
  readonly revision: number;
  readonly itemType: 'duty_subordinate' | 'duty_org_role' | 'part_time_end' | 'insurance_archive';
  readonly subordinateId: string | null;
  readonly orgId: string | null;
  readonly orgRole: string | null;
  readonly receiverId: string | null;
  readonly partTimeRecordId: string | null;
  readonly effectiveDate: string;
  readonly status: 'pending' | 'succeeded' | 'failed';
  readonly attemptCount: number;
  readonly failure: { readonly code: string; readonly message: string; readonly rule: string | null } | null;
}
/** GET /transfers/:id/linkage：按权限裁剪后的联动选项与执行结果。 */
export interface LinkageView {
  readonly businessId: string;
  readonly executedAt: string | null;
  readonly contract: { readonly beforeContractId: string | null; readonly afterContractId: string } | null;
  readonly onTrial: { readonly startDate: string; readonly months: number; readonly expectedEndDate: string } | null;
  readonly handover: { readonly handoverStatus: string } | null;
  readonly salaryReminder: { readonly status: string } | null;
  readonly dutyTransfer: {
    readonly total: number;
    readonly failedCount: number;
    readonly items: readonly LinkageItemView[];
  } | null;
  readonly partTimes: readonly LinkageItemView[];
  /** F-474-8c-2c：社保档案子项（任一调整值可见时返回）。 */
  readonly insuranceArchive?: LinkageItemView | null;
  /** F-481 S2：null = 否；两字段任一不可见时键缺席（linkage/view.ts）。name 不可读时为 null。 */
  readonly esign?: {
    readonly templates: readonly { readonly id: string; readonly name: string | null; readonly available: boolean }[];
  } | null;
}
