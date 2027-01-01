/**
 * 联动校验的原因码与对外提示（F-807，DEC-1641）：抛出处、组织调整的内容校验和各读取出口共用这一份。
 * 职责转交的具体原因只留在库里和审计；响应里看得到转交内容的人给统一文案，看不到的给通用提示，都不带原因码。
 */
export const DUTY_REASON = {
  personNotEligible: 'TRANSFER_PERSON_NOT_ELIGIBLE',
  notReporting: 'TRANSFER_SUBORDINATE_NOT_REPORTING',
  roleNotHeld: 'TRANSFER_ORG_ROLE_NOT_HELD',
} as const;
export const CONTRACT_REASON = {
  notValid: 'TRANSFER_CONTRACT_NOT_VALID',
  inFlight: 'TRANSFER_CONTRACT_IN_FLIGHT',
  changed: 'TRANSFER_CONTRACT_CHANGED',
} as const;

/** 组织调整调动行会记下的职责转交原因；下属记录不在范围内时整单拒绝（DEC-178），行上只有错误码。 */
export const DUTY_ROW_REASONS: ReadonlySet<unknown> = new Set([
  ...Object.values(DUTY_REASON),
  'LINKED_RECORD_OUT_OF_SCOPE',
]);
export const CONTRACT_ROW_REASONS: ReadonlySet<unknown> = new Set(Object.values(CONTRACT_REASON));
/** 合同模块拒绝时行上只有这几种通用错误码，和其他来源分不开（DEC-1647）；只对带合同变更的行用。 */
export const GENERIC_ROW_REASONS: ReadonlySet<unknown> = new Set(['VALIDATION_FAILED', 'CONFLICT', 'NOT_FOUND']);

/** 整单校验、提交、重提、审批编辑、同意（DEC-1634）与执行失败（DEC-1641）对职责转交只给这一条；单行保存仍给具体原因。 */
export const DUTY_INVALID = {
  reason: 'VALIDATION_FAILED',
  message: '职责转交未通过校验，请核对接收人、下属和组织角色',
} as const;
export const HIDDEN_INVALID = { reason: 'VALIDATION_FAILED', message: '有无权查看的内容未通过校验' } as const;

/** 多次执行出错（与组织调整执行同码同文案）；文案固定、不带转交内容，读取时不换。 */
export const EXECUTION_ERROR = { code: 'EXECUTION_ERROR', message: '多次执行出错，已停止重试', rule: null } as const;

interface Failure {
  readonly code: string;
  readonly message: string;
  readonly rule: string | null;
}

/** 响应里的职责转交失败：`visible` 为读者是否看得到转交内容。 */
export function maskDutyFailure(failure: Failure | null, visible: boolean): Failure | null {
  if (!failure || failure.code === EXECUTION_ERROR.code) return failure;
  const { reason, message } = visible ? DUTY_INVALID : HIDDEN_INVALID;
  return { code: reason, message, rule: null };
}
