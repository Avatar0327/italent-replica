/**
 * 平台写命令的统一包装（AGENTS.md §10「并发」「幂等」「审计」；docs/08_设计/R1-T00 §3）。
 * 每个平台写操作都经 runPlatformCommand，在一个事务内完成：
 *   查平台命令台账 → 执行（更新带 revision 条件）→ 写审计 → 登记台账。
 * - 同 commandId 同内容 → 重放首次结果；同 commandId 异内容 → IdempotencyConflictError；
 * - 执行失败后先回查台账（结果未知先回查，DEC-067）：并发的同键同内容请求中败者重放先提交者的结果；
 * - 审计：每个平台命令都写 platform_audit_events（R1-T17）。与租户相关的变更经 ctx.auditTenant 同时写入该租户的
 *   audit_events（事务内显式切到租户路径，租户管理员可见）与平台审计（标出所涉租户）；无租户归属的变更经
 *   ctx.auditPlatform 只写平台审计。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { withTransactionTenantScope } from './after-commit.js';
import type { Db } from './client.js';
import { insertAuditEvent } from './audit.js';
import { classifyCommandFailure, type CommandFailure, type CommandPhase, storageLogCode } from './command-failure.js';
import { platformAuditEvents, platformCommandFailures, platformCommandLedger } from './schema/index.js';
import { APP_ROLE, isUuid, type Tx, withPlatform } from './tenant-context.js';

/** 平台写命令的元信息：操作人（平台方 / 系统任务为 null）与客户端命令 ID。 */
export interface PlatformCommandMeta {
  readonly actorUserId: string | null;
  readonly commandId: string;
  /** 未传目标时仅准入；传数组时合并目标并持锁，空数组只保护操作者。 */
  readonly recheck?: (ctx: PlatformCommandContext, targets?: string[]) => Promise<void>;
}

export interface AuditEntry {
  readonly action: string;
  readonly objectType: string;
  readonly objectId: string;
  readonly before: unknown;
  readonly after: unknown;
}

export interface PlatformCommandContext {
  readonly tx: Tx;
  /** 在同一事务内临时切到租户路径（app_user + app.tenant_id），结束后切回平台角色。 */
  inTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** 写该租户的审计，并在平台审计留一份（subject_tenant_id = 该租户）。 */
  auditTenant(tenantId: string, entry: AuditEntry): Promise<void>;
  /** 只写平台审计；subjectTenantId 标出所涉租户（如开通、备份恢复），无租户归属时省略。 */
  auditPlatform(entry: AuditEntry, subjectTenantId?: string): Promise<void>;
}

/** revision 不一致（AGENTS.md §10「并发」）；API 层映射为 409 REVISION_CONFLICT。 */
export class RevisionConflictError extends Error {
  readonly code = 'REVISION_CONFLICT';
  constructor(
    readonly object: string,
    readonly expectedRevision: number,
  ) {
    super(`${object} 的 revision 已不是 ${expectedRevision}`);
    this.name = 'RevisionConflictError';
  }
}

/** 同一命令 ID 已用于不同内容；API 层映射为 409 IDEMPOTENCY_CONFLICT。 */
export class IdempotencyConflictError extends Error {
  readonly code = 'IDEMPOTENCY_CONFLICT';
  constructor(readonly commandId: string) {
    super(`命令 ID ${commandId} 已用于不同内容的请求`);
    this.name = 'IdempotencyConflictError';
  }
}

export const PLATFORM_SOURCE_ACTION = '平台运营';

const COMMAND_ID = /^[A-Za-z0-9:_-]{1,100}$/;

export async function runPlatformCommand<T>(
  db: Db,
  meta: PlatformCommandMeta,
  op: string,
  input: unknown,
  execute: (ctx: PlatformCommandContext) => Promise<T>,
): Promise<T> {
  const scope = requestScope.getStore();
  if (scope) scope.commandCount = (scope.commandCount ?? 0) + 1;
  const requestHash = platformRequestHash(meta, op, input);
  let phase: CommandPhase = 'execute';
  try {
    return await withPlatform(db, async (tx) => {
      const replay = await findReplay<T>(tx, meta, requestHash);
      if (replay) return replay.value;
      const ctx = contextFor(tx, meta);
      const result = await execute(ctx);
      if (meta.recheck) await meta.recheck(ctx, []);
      await tx.insert(platformCommandLedger).values({ commandId: meta.commandId, requestHash, response: result });
      phase = 'commit';
      return result;
    });
  } catch (error) {
    let final: unknown = error;
    let recheckFailed = false;
    try {
      const replay = await withPlatform(db, (tx) => findReplay<T>(tx, meta, requestHash, true));
      if (replay) return replay.value;
    } catch (recheck) {
      const status = (recheck as { status?: number } | null)?.status;
      if (recheck instanceof IdempotencyConflictError || (meta.recheck && (status === 401 || status === 403))) {
        final = recheck;
      } else recheckFailed = true;
    }
    // DEC-199：平台命令失败写平台层受限通道（仅平台运营可读），原错误照常抛给调用方
    const failure = classifyCommandFailure(final, phase, recheckFailed);
    await recordPlatformFailure(db, meta, op, input, failure);
    if (scope) {
      scope.recorded = true;
      // DEC-1556：仅把本事务回滚的原异常带回请求，平台审计仍保留原始 SQLSTATE。
      if (final === error && !recheckFailed && failure.outcome === 'business_failed' && failure.errorCode === '40P01') {
        scope.deadlock = { error, operation: op };
      }
    }
    if (final !== null && typeof final === 'object') classified.set(final, failure);
    throw final;
  }
}

/**
 * 请求级的“已记录”状态（PR #75 第四轮 N3）：平台路由在一次请求内运行命令，执行器记过失败后入口兜底不再记录——
 * 路由把原错误转换成新的应用错误（如唯一约束 → 409 EMAIL_TAKEN）时也能识别。只在本次请求内有效，
 * 不按命令编号永久去重，同一命令编号的后续失败尝试照常记录。
 */
export interface PlatformFailureScope {
  recorded: boolean;
  /** 同一 HTTP 请求可能先后进入平台和租户执行器。 */
  commandCount?: number;
  deadlock?: { error: unknown; operation: string };
}

const requestScope = new AsyncLocalStorage<PlatformFailureScope>();

export function runInPlatformFailureScope<T>(scope: PlatformFailureScope, run: () => Promise<T>): Promise<T> {
  return requestScope.run(scope, run);
}

/** 执行器对原错误的分类（含提交阶段的“结果未知”）；租户入口兜底记录同一失败时沿用，避免两条通道分类不一致。 */
const classified = new WeakMap<object, CommandFailure>();

export function platformFailureOf(error: unknown): CommandFailure | undefined {
  return error !== null && typeof error === 'object' ? classified.get(error) : undefined;
}

/**
 * 平台命令进入执行器之前就失败（请求体、If-Match、参数校验）时由入口记录（PR #75 第三轮 P2-2）：分类与执行器相同，
 * 只在可信平台身份确认之后调用；租户读不到这条通道（DEC-199）。
 */
export async function recordPlatformEntryFailure(
  db: Db,
  meta: PlatformCommandMeta,
  op: string,
  subjectTenantId: string | null,
  error: unknown,
): Promise<void> {
  await recordPlatformFailure(db, meta, op, { tenantId: subjectTenantId }, classifyCommandFailure(error, 'execute'));
}

async function recordPlatformFailure(
  db: Db,
  meta: PlatformCommandMeta,
  op: string,
  input: unknown,
  failure: CommandFailure,
): Promise<void> {
  const tenantId = (input as { tenantId?: unknown } | null)?.tenantId;
  const entry = {
    id: randomUUID(),
    commandId: meta.commandId,
    operation: op,
    actorUserId: meta.actorUserId,
    subjectTenantId: typeof tenantId === 'string' && isUuid(tenantId) ? tenantId : null,
    ...failure,
    occurredAt: new Date(),
  };
  try {
    await withPlatform(db, (tx) => tx.insert(platformCommandFailures).values(entry));
  } catch (storageError) {
    // F-704：只记录失败分类和错误码，不把整条命令或业务原因交给进程日志。
    const original = { code: failure.errorCode };
    console.error(
      JSON.stringify({
        type: 'audit.platform_command_failure.fallback',
        outcome: failure.outcome,
        errorCode: storageLogCode(original) ?? 'INTERNAL_ERROR',
        storageError: storageLogCode(storageError) ?? 'UNKNOWN',
      }),
    );
  }
}

function platformRequestHash(meta: PlatformCommandMeta, op: string, input: unknown): string {
  if (!COMMAND_ID.test(meta.commandId)) throw new TypeError('平台命令必须携带合法的 commandId');
  return createHash('sha256')
    .update(JSON.stringify({ actorUserId: meta.actorUserId, op, input }))
    .digest('hex');
}

/**
 * 长任务（如定时生效的运维补跑，R1-T08）不能把整段工作包进一个平台事务：开工前先回查台账，同键同内容返回首次结果，
 * 同键异内容抛 IdempotencyConflictError，未执行过返回 undefined；做完后仍经 runPlatformCommand 登记结果
 * （并发同键时以先登记者为准）。
 */
export async function findPlatformCommandResult<T>(
  db: Db,
  meta: PlatformCommandMeta,
  op: string,
  input: unknown,
): Promise<{ value: T } | undefined> {
  const requestHash = platformRequestHash(meta, op, input);
  return withPlatform(db, (tx) => findReplay<T>(tx, meta, requestHash));
}

async function findReplay<T>(tx: Tx, meta: PlatformCommandMeta, requestHash: string, afterFailure = false) {
  const { commandId } = meta;
  if (meta.recheck) await meta.recheck(contextFor(tx, meta));
  const [entry] = await tx.select().from(platformCommandLedger).where(eq(platformCommandLedger.commandId, commandId));
  if ((entry || afterFailure) && meta.recheck) await meta.recheck(contextFor(tx, meta), []);
  if (!entry) return undefined;
  if (entry.requestHash !== requestHash) throw new IdempotencyConflictError(commandId);
  return { value: reviveEntityTimestamps(entry.response) as T };
}

function contextFor(tx: Tx, meta: PlatformCommandMeta): PlatformCommandContext {
  let current: string | null = null; // 当前所处的租户上下文；可重入，但同一时刻只允许一个租户
  // 租户上下文内写的租户审计，其平台审计副本要在切回平台角色后写（app_user 无权写平台审计）
  const deferred: { entry: AuditEntry; tenantId: string }[] = [];
  const inTenant = async <R>(tenantId: string, fn: (tx: Tx) => Promise<R>): Promise<R> => {
    if (!isUuid(tenantId)) throw new TypeError('inTenant：租户 ID 必须是 UUID');
    if (current === tenantId) return fn(tx);
    if (current !== null) throw new Error('inTenant：不允许在一个租户上下文中嵌套另一个租户');
    await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`);
    await tx.execute(sql.raw(`SET LOCAL ROLE ${APP_ROLE.tenant}`));
    current = tenantId;
    const result = await withTransactionTenantScope(
      tx,
      tenantId,
      (flush) => inTenant(tenantId, flush),
      () => fn(tx),
    );
    // 延迟约束触发器（任职时间线完整性等，均 INITIALLY DEFERRED）默认到提交时才执行，那时已切回平台角色、
    // 读不了租户表（权限不足）。离开租户上下文前就地执行完毕，再恢复为延迟（与各约束的初始模式一致）。
    // 例：停用异常管理员时接管合并会签席位、重新结算后批准业务（PR #60 第三轮在真 PostgreSQL 上发现）。
    // F-648 的私有两阶段发布算在根事务尾部。离开租户路径时仍校验所有 public 业务约束。
    await tx.execute(sql`
      DO $$
      DECLARE names text;
      BEGIN
        SELECT string_agg(DISTINCT format('%I.%I', 'public', conname), ', ') INTO names
          FROM pg_catalog.pg_constraint WHERE connamespace = 'public'::regnamespace AND condeferrable;
        IF names IS NOT NULL THEN
          EXECUTE 'SET CONSTRAINTS ' || names || ' IMMEDIATE';
        END IF;
      END $$`);
    await tx.execute(sql`SET CONSTRAINTS ALL DEFERRED`);
    await tx.execute(sql.raw(`SET LOCAL ROLE ${APP_ROLE.platform}`));
    await tx.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
    current = null;
    for (const pending of deferred.splice(0)) await auditPlatform(pending.entry, pending.tenantId);
    return result;
  };
  const row = (entry: AuditEntry) => ({ ...entry, actorUserId: meta.actorUserId, commandId: meta.commandId });
  const auditPlatform = async (entry: AuditEntry, subjectTenantId?: string) => {
    if (current !== null) throw new Error('auditPlatform：须在平台路径上调用，不能在租户上下文内');
    await tx.insert(platformAuditEvents).values({ ...row(entry), subjectTenantId: subjectTenantId ?? null });
  };
  return {
    tx,
    inTenant,
    auditTenant: async (tenantId, entry) => {
      await inTenant(tenantId, async (t) => {
        // 平台运营对租户的变更（开通、状态、成员、许可、恢复）：来源动作记“平台运营”，不与定时任务混淆（R1-T16）
        await insertAuditEvent(t, { tenantId, ...row(entry), source: { sourceAction: PLATFORM_SOURCE_ACTION } });
      });
      // 在租户上下文内调用时（可重入）推迟到切回平台路径后再写，见 flushPlatform
      if (current === null) await auditPlatform(entry, tenantId);
      else deferred.push({ entry, tenantId });
    },
    auditPlatform,
  };
}

/**
 * 平台命令的结果都是单个实体行（租户、用户、成员关系、系统预置）。台账以 JSON 保存，Date 变成 ISO 字符串；
 * 重放时只还原实体行顶层的已知时间戳列，不触碰其他字段——尤其是 value 等业务 JSON 里的同名或形似字段。
 */
const ENTITY_TIMESTAMP_COLUMNS = ['createdAt', 'updatedAt'] as const;

export function reviveEntityTimestamps(response: unknown): unknown {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) return response;
  const entity: Record<string, unknown> = { ...response };
  for (const column of ENTITY_TIMESTAMP_COLUMNS) {
    const v = entity[column];
    if (typeof v === 'string') entity[column] = new Date(v);
  }
  return entity;
}
