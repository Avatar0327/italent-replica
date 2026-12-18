import { z } from 'zod';
import { EMPLOYMENT_STATUS_FIELDS, type CustomFieldOption } from '@italent/domain';
import { AppError } from '../../errors.js';
import { provinceCodeSchema, provinceCodeError } from '../insurance/province-code.js';
import { validIsoDate } from '../org/read-model.js';
import {
  BUSINESS_KINDS,
  PRESET_FIELD_NAMES,
  emptyPresetFields,
  type EmploymentContext,
  type EmploymentBusinessPatch,
  type NormalizedEmploymentInput,
  type CustomValue,
} from './types.js';

export const PRESET_FIELDS = PRESET_FIELD_NAMES;
export const INHERITED_FIELDS = PRESET_FIELDS.filter(
  (field) => !['isDepartmentHead', 'isStoreManager', 'addedSubordinateIds', 'employType'].includes(field),
);
export const emptyFields = emptyPresetFields;
export const normalizedUuid = z.uuid().transform((value) => value.toLowerCase());
const uuid = normalizedUuid.nullable().optional();
const text = z.string().max(2000).nullable().optional();
export const presetFieldsSchema = z.strictObject({
  departmentId: uuid,
  positionId: uuid,
  postId: uuid,
  levelId: uuid,
  gradeId: uuid,
  directManagerId: uuid,
  dottedManagerId: uuid,
  sequenceId: uuid,
  professionalLineId: uuid,
  place: text,
  placeRegionCode: provinceCodeSchema.optional(),
  employmentType: uuid,
  employmentSource: text,
  workYearCompanyBefore: z
    .number()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER / 100)
    .multipleOf(0.01)
    .optional(),
  employmentForm: text,
  dimension1: text,
  dimension2: text,
  dimension3: text,
  dimension4: text,
  dimension5: text,
  jobNumber: z.string().trim().min(1).max(100).nullable().optional(),
  remarks: text,
  isKeyPerson: z.boolean().nullable().optional(),
  isDepartmentHead: z.boolean().nullable().optional(),
  isStoreManager: z.boolean().nullable().optional(),
  addedSubordinateIds: z
    .array(normalizedUuid)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length)
    .nullable()
    .optional(),
  employType: z.enum(['internal', 'intern', 'external']).nullable().optional(),
});
const date = z.string().refine(validIsoDate, '日期必须为合法 YYYY-MM-DD');
export const customFields = z
  .record(z.uuid(), z.union([z.string().max(2000), z.number().finite(), z.boolean(), z.null()]))
  .refine((value) => Object.keys(value).length <= 200, '自定义字段最多 200 项');
const formId = z.string().trim().min(1).max(100);
const businessSchema = z.strictObject({
  kind: z.enum(BUSINESS_KINDS),
  mode: z.enum(['direct', 'application']),
  effectiveDate: date.optional(),
  lastWorkDate: date.nullable().optional(),
  formId: formId.default('standard'),
  fields: presetFieldsSchema.default({}),
  customFields: customFields.default({}),
});
const patchSchema = z.strictObject({
  pendingTransferAck: z.string().max(200).optional(),
  confirmed: z.boolean().optional(),
  effectiveDate: date.optional(),
  lastWorkDate: date.nullable().optional(),
  fields: presetFieldsSchema.optional(),
  customFields: customFields.optional(),
});

/**
 * 人员状态 / 入职状态只能经业务流转更新（15 §9.3）：新增业务、任职编辑、导入、批量编辑带了这两个字段
 * （含显式清空）一律拒绝，给出可机读原因；字段权限层另把它们登记为系统字段（不可授编辑）。
 */
function assertNoStatusFields(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  const body = value as Record<string, unknown>;
  const fields = body.fields && typeof body.fields === 'object' ? (body.fields as Record<string, unknown>) : {};
  const touched = EMPLOYMENT_STATUS_FIELDS.filter(
    (field) => Object.hasOwn(body, field) || Object.hasOwn(fields, field),
  );
  if (touched.length)
    throw new AppError('VALIDATION_FAILED', '人员状态、入职状态只能经业务流转更新，不能手工修改', {
      reason: 'EMPLOYEE_STATUS_READONLY',
      fields: touched,
    });
}

export function normalizeEmploymentInput(_ctx: EmploymentContext, value: unknown): NormalizedEmploymentInput {
  return parseEmploymentInput(value);
}

/** 只做结构与日期推导，不读库；导入批次在鉴权前据此做批内校验。 */
export function parseEmploymentInput(value: unknown): NormalizedEmploymentInput {
  assertNoStatusFields(value);
  const parsed = businessSchema.safeParse(value);
  if (!parsed.success) throw employmentInputError(parsed.error);
  const input = parsed.data;
  // R2-T08 §4.1：组织调整的审批路径只走组织调整申请单（DEC-526②），通用任职入口不再接 application 方式
  if (input.kind === 'org_adjustment' && input.mode === 'application')
    throw new AppError('VALIDATION_FAILED', '组织调整申请请在组织调整申请单中发起', {
      reason: 'ORG_ADJUSTMENT_KIND_RESERVED',
    });
  let effectiveDate = input.effectiveDate;
  if (input.kind === 'leave' || input.kind === 'retirement') {
    if (!input.lastWorkDate) throw new AppError('VALIDATION_FAILED', '离职或退休必须填写最后工作日');
    const next = dayAfter(input.lastWorkDate);
    if (effectiveDate && effectiveDate !== next) throw new AppError('VALIDATION_FAILED', '生效日必须是最后工作日次日');
    effectiveDate = next;
  } else if (input.lastWorkDate) {
    throw new AppError('VALIDATION_FAILED', '只有离职或退休业务可设置最后工作日');
  }
  if (!effectiveDate) throw new AppError('VALIDATION_FAILED', '必须填写业务生效日期');
  return { ...input, effectiveDate, lastWorkDate: input.lastWorkDate ?? null };
}

/**
 * 转正业务（经 regularization.ts 的单一入口）：校验同通用业务，但生效日可不填——由入口按预计试用结束日取次日（F-205）。
 */
export function parseRegularizationBusinessInput(value: unknown) {
  assertNoStatusFields(value);
  const parsed = businessSchema.safeParse(value);
  if (!parsed.success) throw employmentInputError(parsed.error);
  if (parsed.data.lastWorkDate) throw new AppError('VALIDATION_FAILED', '只有离职或退休业务可设置最后工作日');
  return parsed.data;
}

export function normalizeBusinessPatch(value: unknown): EmploymentBusinessPatch {
  assertNoStatusFields(value);
  const parsed = patchSchema.safeParse(value);
  if (!parsed.success) throw employmentInputError(parsed.error, true);
  if (!Object.keys(parsed.data).length) throw new AppError('VALIDATION_FAILED', '任职修改字段不合法');
  return parsed.data;
}

function employmentInputError(error: z.ZodError, patch = false): AppError {
  if (error.issues.some(({ path }) => path[0] === 'fields' && path[1] === 'placeRegionCode'))
    return provinceCodeError('placeRegionCode', 'REGION_CODE_INVALID');
  if (patch) return new AppError('VALIDATION_FAILED', '任职修改字段不合法');
  return new AppError('VALIDATION_FAILED', '任职业务字段不合法', error.issues);
}

/** F-605 §3.1：共用过预置字段 schema 的专用入口仍按自己的字段白名单。 */
export function rejectPlaceRegionInput(fields?: object | null) {
  if (fields && Object.hasOwn(fields, 'placeRegionCode'))
    throw new AppError('VALIDATION_FAILED', '当前表单不允许编辑此任职字段');
}

export function businessDate(value: string): string {
  if (!validIsoDate(value)) throw new AppError('VALIDATION_FAILED', '业务日期必须为合法 YYYY-MM-DD');
  return value;
}

export function dayAfter(value: string): string {
  businessDate(value);
  const day = new Date(`${value}T00:00:00.000Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  return businessDate(day.toISOString().slice(0, 10));
}

export function validateCustomValue(
  value: unknown,
  type: string,
  options: readonly CustomFieldOption[] = [],
  previous?: unknown,
): CustomValue {
  if (value === null) return null;
  if (type === 'select') {
    const selected = options.find((option) => option.value === value);
    if (selected && (selected.enabled || value === previous)) return selected.value;
    throw new AppError('VALIDATION_FAILED', '单选值须为启用选项或沿用原值');
  }
  const schemas = {
    text: z.string().max(2000),
    integer: z.number().int().safe(),
    decimal: z.number().finite(),
    boolean: z.boolean(),
    date,
  };
  const schema = schemas[type as keyof typeof schemas];
  const parsed = schema?.safeParse(value);
  if (!parsed?.success) throw new AppError('VALIDATION_FAILED', '自定义字段值与字段类型不符');
  return parsed.data;
}
