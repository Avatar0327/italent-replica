import {
  IdempotencyConflictError,
  LastTenantAdminError,
  pgErrorCode,
  RevisionConflictError,
  storageLogCode,
} from '@italent/db';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { currentAuditRequest } from './audit/request-context.js';

/**
 * 统一错误码（AGENTS.md §10「错误」）。客户端只按 `code` 判断，不解析中文 message。
 * 404/500 为框架兜底，不属于业务错误码集合。
 */
export const ERROR_STATUS = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  FIELD_FORBIDDEN: 403,
  VALIDATION_FAILED: 400,
  // F-139a：历史离职导入整批校验不过（逐行原因在 details.rows），零写入。
  IMPORT_ROWS_INVALID: 400,
  // F-325 / DEC-685①：日工资标准的金额校验按派发契约返回 422。
  DAILY_WAGE_STANDARD_INVALID: 422,
  EMPLOYMENT_FORM_INVALID: 422,
  EMPLOYMENT_TYPE_INVALID: 422,
  // F-316 / DEC-678：交接节点空审批人配置的语义校验；既有校验仍用 400。
  APPROVAL_EMPTY_APPROVER_POLICY_INVALID: 422,
  APPROVAL_SOURCE_INVALID: 422,
  SELF_TRANSFER_DATE_UNAVAILABLE: 400,
  CONFLICT: 409,
  PRECHECK_EXPIRED: 409,
  DECISIONS_INCOMPLETE: 409,
  // 多租户（R1-T00）：非成员与租户不存在同码，不泄露租户是否存在；只有成员才会看到 TENANT_UNAVAILABLE
  TENANT_CONTEXT_REQUIRED: 400,
  TENANT_NOT_MEMBER: 403,
  TENANT_UNAVAILABLE: 403,
  SETTING_READ_ONLY: 403,
  // 并发与幂等（AGENTS.md §10）
  REVISION_REQUIRED: 400,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  REVISION_CONFLICT: 409,
  ORG_FUTURE_VERSION_EXISTS: 409,
  // F-296：直接停用含编制的组织（11e 前临时关口）
  ORG_DEACTIVATE_ESTABLISHMENT_END_NOT_AVAILABLE: 409,
  JOB_FUTURE_VERSION_EXISTS: 409,
  EST_FUTURE_VERSION_EXISTS: 409,
  IDEMPOTENCY_CONFLICT: 409,
  COMMAND_VOIDED: 409,
  // 甲-5a-3b：退休每日批次的失败告警错误码（租约过期中止 / 有员工处理失败），只进告警日志，不经 HTTP 返回
  RETIREMENT_BATCH_ABORTED: 409,
  RETIREMENT_BATCH_FAILED: 409,
  // F-061：保存对象权限时带的对象目录指纹与服务端当前不一致（目录或租户扩展字段变了），刷新后重提
  CATALOG_CHANGED: 409,
  // F-479：同一所有人未绑定的临时附件已达上限（删除或等待过期后再登记）
  ATTACHMENT_TEMP_LIMIT: 409,
  // F-479 S2：绑定到载体的引用校验（只回显下标）、张数上限、只读载体的写入、封存时字节缺失
  ATTACHMENT_INVALID: 400,
  ATTACHMENT_LIMIT: 400,
  ATTACHMENT_REFS_READONLY: 400,
  ATTACHMENT_MISSING: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  SERVICE_UNAVAILABLE: 503,
  // 429（AGENTS.md §10，DEC-377②）只用于请求频率限制与认证失败锁定，响应带 Retry-After；
  // 业务冷却（360 生成报告等）仍是 409 CONFLICT + details.reason = RATE_LIMITED，不在此列
  REQUEST_RATE_LIMITED: 429,
  AUTH_LOCKED: 429,
  LINKED_RECORD_OUT_OF_SCOPE: 404,
  NOT_FOUND: 404,
  // F-039：路由声明的运行时自检失败（注册实例与声明的 method / 路径不一致），fail-closed
  ROUTE_POLICY_MISMATCH: 500,
  // F-039 接管 T1：shared 点校验未完成就返回，丢弃响应（DEC-363④，fail-closed）
  ROUTE_POLICY_UNCHECKED: 500,
  INTERNAL_ERROR: 500,
} as const satisfies Record<string, ContentfulStatusCode>;

export type ErrorCode = keyof typeof ERROR_STATUS;

export interface ErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    details?: unknown;
  };
}

export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }

  get status(): ContentfulStatusCode {
    return ERROR_STATUS[this.code];
  }
}

export function errorResponse(c: Context, code: ErrorCode, message: string, details?: unknown): Response {
  const body: ErrorBody = { error: { code, message, ...(details === undefined ? {} : { details }) } };
  return c.json(body, ERROR_STATUS[code]);
}

/** F-653 / F-704：驱动异常的消息、参数和 cause 都可能含业务样本，只允许已登记的应用码、SQLSTATE 和连接码。 */
export function errorLogCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && Object.hasOwn(ERROR_STATUS, code)) return code;
  return storageLogCode(error) ?? 'INTERNAL_ERROR';
}

export function logErrorCode(error: unknown): void {
  console.error(errorLogCode(error));
}

// DEC-1556：长任务也通过平台执行器写总回执，只有已核实整条命令在一个事务内的操作可以重提。
const singleTransactionOps = new Set([
  'tenant.create',
  'tenant.provision',
  'tenant.set_status',
  'user.create',
  'user.set_status',
  'tenant_membership.grant',
  'tenant_membership.revoke',
  'system_setting.upsert',
  'platform_operator.grant',
  'platform_operator.revoke',
  'permission.bootstrap_tenant_admin',
  'license_pool.set_quota',
  'license_pool.issue',
  'tenant.standard_profiles.backfill',
  'tenant.seeds.backfill',
  'tenant.talent-review.calc-formulas.rebind',
]);

/** DEC-1555：租户审计和 HTTP 出口共用。只认可本次请求唯一命令回滚时登记的同一个异常。 */
export function deadlockConflict(error: unknown): AppError | undefined {
  const request = currentAuditRequest();
  const scope = request?.state.commands;
  if (!request?.commandId || scope?.commandCount !== 1 || request.state.usedDerivedCommand) return;
  const platform = scope.deadlock;
  const singlePlatform = platform && platform.error === error && singleTransactionOps.has(platform.operation);
  if (!singlePlatform && request.state.tenantDeadlock !== error) return;
  if (pgErrorCode(error) === '40P01') {
    return new AppError('CONFLICT', '并发写入冲突，请刷新后重试', { reason: 'CONCURRENT_WRITE' });
  }
}

/** app.onError：模块错误优先，未转换的驱动异常只向日志写错误码。 */
export function handleError(err: Error, c: Context): Response {
  if (err instanceof AppError || err instanceof LastTenantAdminError)
    return errorResponse(c, err.code, err.message, err.details);
  if (err instanceof RevisionConflictError) {
    return errorResponse(c, 'REVISION_CONFLICT', err.message, { expected: err.expectedRevision });
  }
  if (err instanceof IdempotencyConflictError) return errorResponse(c, 'IDEMPOTENCY_CONFLICT', err.message);
  logErrorCode(err);
  const conflict = deadlockConflict(err);
  if (conflict) return errorResponse(c, conflict.code, conflict.message, conflict.details);
  return errorResponse(c, 'INTERNAL_ERROR', '服务器内部错误');
}
