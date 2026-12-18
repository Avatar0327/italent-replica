import {
  INTEGRATION_POOL_ASSESSMENT_TYPES,
  INTEGRATION_POOL_CATEGORIES,
  INTEGRATION_POOL_DEFERRED_CATEGORIES,
  INTEGRATION_POOL_FORM_KINDS,
  type IntegrationPoolCategory,
  type Tx,
} from '@italent/db';
import {
  APPROVAL_TYPES,
  ASSESSMENT_NAME_MAX,
  ASSESSMENT_TYPES,
  isApprovalType,
  type ApprovalTypeCode,
} from '@italent/domain';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import type { IntegrationProcessAdapter, IntegrationProcessRegistrations } from './integration-process-adapter.js';
import { hasPublishedProcess, readProcessRegistrations } from './integration-process-registry.js';

/** 端口按用途分组：路由只要求自己会调用的那组（F-039 声明与实际检查对应），缺省要求全部。 */
const processPorts = {
  read: ['locate', 'canResubmit'],
  launch: ['authorizeLaunch', 'checkDuplicate', 'launch', 'authorizeReceipt'],
  close: ['close'],
} as const satisfies Record<string, readonly (keyof IntegrationProcessAdapter)[]>;
export type ProcessCapability = keyof typeof processPorts;
const allCapabilities = Object.keys(processPorts) as ProcessCapability[];

/** F-617 §1：全局类型与业务显式登记取交集。停用的适配器只为已有绑定保留处理能力。 */
export function integrationProcessAdapterFor(
  approvalType: string,
  registrations: IntegrationProcessRegistrations = {},
  phase: 'launch' | 'bound' = 'launch',
  capabilities: readonly ProcessCapability[] = allCapabilities,
): IntegrationProcessAdapter | undefined {
  if (!isApprovalType(approvalType) || APPROVAL_TYPES[approvalType].adapter === 'probation_assessment') return;
  const registration = Object.hasOwn(registrations, approvalType) ? registrations[approvalType] : undefined;
  const adapter = registration?.adapter;
  if (
    !registration ||
    (phase === 'launch' && registration.enabled !== true) ||
    adapter?.businessType !== APPROVAL_TYPES[approvalType].adapter
  )
    return;
  if (capabilities.every((group) => processPorts[group].every((port) => typeof adapter[port] === 'function')))
    return adapter as IntegrationProcessAdapter;
}

export function integrationProcessUnavailable(phase: 'configuration' | 'execution') {
  return new AppError(phase === 'configuration' ? 'VALIDATION_FAILED' : 'CONFLICT', '融入办理流程暂未开放', {
    reason: 'INTEGRATION_PROCESS_UNAVAILABLE',
  });
}

const names: Record<IntegrationPoolCategory, string> = {
  administrative: '行政事项',
  team_integration: '团队融入',
  work_integration: '工作融入',
  new_employee_introduction: '新员工介绍',
  probation_assessment: '试用期考核',
  learning_plan: '学习计划',
  probation_goal_plan: '试用期目标计划',
  survey: '问卷调查',
  other: '其他',
};

function categoryEnabled(code: string): boolean {
  return !INTEGRATION_POOL_DEFERRED_CATEGORIES.some((deferred) => deferred === code);
}

export function integrationProcessCategoryEnabled(code: string) {
  return (
    (INTEGRATION_POOL_CATEGORIES as readonly string[]).includes(code) &&
    code !== 'probation_assessment' &&
    categoryEnabled(code)
  );
}

/** 候选流程类型：生产登记且同租户有可用发布流程的类型（F-617 §1，只给类型码与名称）。 */
export async function integrationProcessChoices(tx: Tx, tenantId: string) {
  const registrations = configurationProcesses();
  const choices: { code: string; name: string }[] = [];
  for (const code of Object.keys(registrations))
    if (
      isApprovalType(code) &&
      integrationProcessAdapterFor(code, registrations, 'launch', ['read']) &&
      (await hasPublishedProcess(tx, tenantId, code))
    )
      choices.push({ code, name: APPROVAL_TYPES[code].name });
  return choices;
}

/** 新配置（创建、改配、重新启用、挂接）的同租户发布态门禁；已有条目的停用与读取不经过这里。 */
export async function requireConfigurableProcess(tx: Tx, tenantId: string, action: IntegrationPoolAction) {
  if (action.type !== 'process') return;
  if (!(await hasPublishedProcess(tx, tenantId, action.approvalType as ApprovalTypeCode)))
    throw integrationProcessUnavailable('configuration');
}

export function integrationPoolOptions(processTypes: readonly { code: string; name: string }[] = []) {
  return {
    items: INTEGRATION_POOL_CATEGORIES.map((code) => ({ code, name: names[code], enabled: categoryEnabled(code) })),
    assessmentTypes: INTEGRATION_POOL_ASSESSMENT_TYPES.map((code) => ({ code, name: ASSESSMENT_TYPES[code] })),
    processTypes,
  };
}

const fieldCode = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);
const formField = z.strictObject({
  code: fieldCode,
  label: z.string().trim().min(1).max(100),
  kind: z.enum(INTEGRATION_POOL_FORM_KINDS),
  required: z.boolean(),
});
const actionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('form'),
    fields: z
      .array(formField)
      .max(50)
      .refine((fields) => new Set(fields.map(({ code }) => code)).size === fields.length, '办理表单字段编码不能重复'),
  }),
  z.strictObject({
    type: z.literal('assessment'),
    assessmentType: z.enum(INTEGRATION_POOL_ASSESSMENT_TYPES),
    name: z.string().trim().min(1).max(ASSESSMENT_NAME_MAX),
  }),
  z.strictObject({ type: z.literal('process'), approvalType: z.string().min(1).max(100) }),
]);
export type IntegrationPoolAction = z.output<typeof actionSchema>;

export const poolCategory = z.enum(INTEGRATION_POOL_CATEGORIES);
export const poolCreateBody = z.strictObject({
  code: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(2000).nullable().optional(),
  category: poolCategory,
  enabled: z.boolean().optional(),
  action: z.unknown(),
});
export const poolPatchBody = poolCreateBody
  .omit({ code: true })
  .partial()
  .refine((input) => Object.keys(input).length > 0, '至少指定一项修改');

export type PoolCreateInput = z.output<typeof poolCreateBody>;
export type PoolPatchInput = z.output<typeof poolPatchBody>;

/** 配置期只判“该类型是否有生产适配器”：授权在发起、回执时按当时的现权复核（F-617 §1）。 */
const configurationProcesses = () =>
  readProcessRegistrations({ authorize: () => Promise.resolve(false), clock: () => new Date(0) });

function checkedProcessAction(category: IntegrationPoolCategory, value: unknown): IntegrationPoolAction {
  const parsed = actionSchema.safeParse(value);
  if (!parsed.success || parsed.data.type !== 'process') throw integrationProcessUnavailable('configuration');
  if (!isApprovalType(parsed.data.approvalType))
    throw new AppError('VALIDATION_FAILED', '审批类型未注册', { reason: 'APPROVAL_TYPE_UNKNOWN' });
  if (!integrationProcessAdapterFor(parsed.data.approvalType, configurationProcesses(), 'launch', ['read'])) {
    throw integrationProcessUnavailable('configuration');
  }
  if (!integrationProcessCategoryEnabled(category)) {
    throw new AppError('VALIDATION_FAILED', '融入任务类别与办理动作不匹配', {
      reason: 'INTEGRATION_CATEGORY_ACTION_MISMATCH',
    });
  }
  return parsed.data;
}

/** R2-T01 §7.1：创建、编辑、挂接与后续执行共用同一个解码口径。 */
export function checkIntegrationPoolAction(category: IntegrationPoolCategory, value: unknown): IntegrationPoolAction {
  const { type, assessmentType } = (value ?? {}) as Partial<Record<'type' | 'assessmentType', unknown>>;
  if (type === 'performance_activity' || assessmentType === 'performance_activity') {
    throw new AppError('VALIDATION_FAILED', '绩效活动暂未开放，请选择试用中考核或转正考核', {
      reason: 'INTEGRATION_PERFORMANCE_ACTIVITY_UNAVAILABLE',
    });
  }
  if (type === 'process') return checkedProcessAction(category, value);
  if (!categoryEnabled(category)) {
    throw new AppError('VALIDATION_FAILED', '该融入任务类别暂未开放', { reason: 'INTEGRATION_CATEGORY_UNAVAILABLE' });
  }
  const parsed = actionSchema.safeParse(value);
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', '融入办理动作不合法', parsed.error.issues);
  const action = parsed.data;
  if ((category === 'probation_assessment') !== (action.type === 'assessment')) {
    throw new AppError('VALIDATION_FAILED', '融入任务类别与办理动作不匹配', {
      reason: 'INTEGRATION_CATEGORY_ACTION_MISMATCH',
    });
  }
  return action;
}
