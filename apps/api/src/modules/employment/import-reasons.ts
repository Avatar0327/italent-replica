// §8.0 表 3。按来源分别复核，不能把申请权当作考核权。
export type GateSource =
  'transfer_request' | 'regularization_request' | 'probation_assessment' | 'regularization_assessment';
type Gate = 'transfer' | 'regularization';
export const sources = {
  transfer_request: 'transfer',
  regularization_request: 'regularization',
  probation_assessment: 'regularization',
  regularization_assessment: 'regularization',
} satisfies Record<GateSource, Gate>;

type Rule = Gate | 'file' | 'plain' | 'old' | 'person' | 'namespace' | 'target' | 'reference' | 'hidden';
function group<K extends string>(rule: Rule, ...codes: K[]) {
  return Object.fromEntries(codes.map((code) => [code, rule])) as Record<K, Rule>;
}
const classified = {
  ...group('file', 'REQUIRED', 'TOO_LONG', 'INVALID_FORMAT', 'INVALID_DATE', 'INVALID_EMAIL', 'DATE_IN_FUTURE'),
  ...group('file', 'DUPLICATE_IN_FILE', 'KIND_NOT_SUPPORTED', 'MANAGER_CYCLE', 'PARENT_CYCLE'),
  ...group('plain', 'MANAGER_ROW_FAILED', 'REF_NOT_FOUND', 'FIELD_WRITE_FORBIDDEN', 'FIELD_HIDDEN'),
  ...group('plain', 'EMPLOYEE_GROUP_ROLLED_BACK', 'CHUNK_ROLLED_BACK', 'STAGE_BLOCKED_BY_DATA_ERRORS'),
  ...group('plain', 'IMPORT_SCOPE_REQUIRED', 'REGULARIZATION_SCOPE_REQUIRED', 'TRANSFER_SCOPE_REQUIRED'),
  ...group('plain', 'IGNORED_ON_OVERWRITE', 'NO_MANAGEMENT_UNIT', 'MANAGEMENT_UNIT_REQUIRED'),
  ...group('old', 'PENDING_SAME_KEY', 'APPROVED_NOT_EFFECTIVE', 'ASSIGNMENT_EXISTS', 'TARGET_AMBIGUOUS'),
  ...group('person', 'PERSON_EXISTS', 'KEY_MISMATCH', 'TARGET_LEFT', 'LOGIN_BOUND_OTHER'),
  ...group('namespace', 'CODE_CONFLICT'),
  ...group('target', 'TARGET_CHANGED', 'TARGET_GONE', 'CONFLICT_APPEARED'),
  ...group('reference', 'REF_DISABLED', 'REF_AMBIGUOUS'),
  ...group('transfer', 'TRANSFER_IN_REVIEW', 'TRANSFER_APPROVED_PENDING'),
  ...group('regularization', 'PROBATION_PROCESS_IN_REVIEW'),
  ...group('hidden', 'CONFLICT', 'NOT_FOUND', 'REVISION_CONFLICT', 'LINKED_RECORD_OUT_OF_SCOPE'),
  ...group('hidden', 'ORG_FUTURE_VERSION_EXISTS', 'JOB_FUTURE_VERSION_EXISTS', 'IDEMPOTENCY_CONFLICT'),
  ...group('plain', 'REVISION_REQUIRED', 'IDEMPOTENCY_KEY_REQUIRED', 'UNAUTHENTICATED', 'FORBIDDEN'),
  ...group('plain', 'FIELD_FORBIDDEN', 'TENANT_NOT_MEMBER', 'TENANT_UNAVAILABLE', 'TENANT_CONTEXT_REQUIRED'),
};
type Failure = 'SUBMITTER_FORBIDDEN' | 'SYSTEM_ERROR' | 'VALIDATION_FAILED' | 'RESULT_SCOPE_CHANGED';
export type ImportReason = keyof typeof classified | Failure;
const disclosure: Record<ImportReason, Rule> = {
  ...classified,
  ...group('plain', 'SUBMITTER_FORBIDDEN', 'SYSTEM_ERROR', 'VALIDATION_FAILED', 'RESULT_SCOPE_CHANGED'),
};
export const REASON_DISCLOSURE: ReadonlyMap<string, Rule> = new Map(Object.entries(disclosure));

export function isImportReason(code: unknown): code is ImportReason {
  return typeof code === 'string' && REASON_DISCLOSURE.has(code);
}

export function importReason(code: string): ImportReason {
  return isImportReason(code) ? code : 'RESULT_SCOPE_CHANGED';
}

export const FIELD_HIDDEN_TEXT = '无查看权限，错误原因已隐藏';

export function isHiddenFieldText(value: string | null | undefined): boolean {
  return value?.trim() === FIELD_HIDDEN_TEXT;
}
