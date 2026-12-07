import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import type { Authorizer } from '../../authorization.js';
import { AppError, type ErrorCode } from '../../errors.js';
import type { TenantContext } from '../../tenant-context.js';
import { recordAudit } from '../../audit/record.js';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import type { ForeignField } from './foreign-fields.js';

/**
 * 用户 / 租户 ID 按数据库 UUID 语义规范化（与 R6-1 派单闸锁键同口径）：入参已校验为 8-4-4-4-12 的十六进制写法，
 * 规范形式即小写。审批模块在入口统一规范化，大小写不同的同一 UUID 在比较、去重、一人一票计数时都是同一个人
 * （F-003 第二轮 P2-1）。
 */
export function canonicalId(id: string): string {
  return id.toLowerCase();
}

/** 按用户解析某业务对象的可查看字段（undefined = 全部可见）；由路由用授权器注入。 */
export interface FieldAccess {
  viewable(tx: Tx, userId: string, objectCode: string): Promise<ReadonlySet<string> | undefined>;
  /** 载荷中嵌套的其他对象字段（foreign-fields.ts）；未提供时按看不到处理。 */
  foreignVisible?(tx: Tx, userId: string, field: ForeignField): Promise<boolean>;
}

/** 审批命令上下文：时钟与命令 ID 由路由注入，事件时间存 UTC（DEC-056）。 */
export interface ApprovalContext extends TenantContext {
  /** F-140：审批改期的确认控制项，和编辑字段分开，不能绕过节点字段授权。 */
  readonly exitReschedule?: { readonly pendingTransferAck?: string; readonly confirmed?: boolean };
  readonly now: Date;
  readonly commandId: string;
  readonly expectedRevision: number;
  /** 同人自动跳过前要按候选审批人的当前字段权限做盲审（清单 5）；未注入时按看不到处理（fail-closed）。 */
  readonly fields?: FieldAccess;
  /** 合同 / 发展计划（R2-1）重提在 openOwn 已按员工→业务→实例加锁后，再于事务内复核当前功能/范围/字段权限。 */
  readonly recheckContractResubmit?: (tx: Tx, instanceId: string, corrections: Row) => Promise<void>;
  /**
   * 审批中编辑离职单的授权器（审批路由注入；R2-T03 §4，DEC-455）：适配器只在离职编辑时于命令事务内复核按钮与字段权，
   * 未注入一律拒绝（fail-closed）。不叫 authorize：审批上下文会整体传进任职 / 编制共用写路径，那里见到 authorize
   * 就按操作人复核 HR 范围并在事务外取连接，会拦住调动、合同等业务的审批（#388 CI 回归）。
   */
  readonly exitEditAuthorize?: Authorizer;
  /** F-036 §6.4：只判迟到重建的其他任职目标。 */
  readonly lateRebuildAuthorize?: Authorizer;
  /**
   * 办理份捕获的授权器（审批路由注入，F-476 P8 P2-1，DEC-869）：业务 provider 在办理事务内按办理人算源对象的披露上限
   * （行范围与字段）；未注入时按看不到处理（fail-closed）。
   */
  readonly handlingAuthorize?: Authorizer;
  /** 审计与日志记录的操作人；系统自动处理（如成员停用时的接管，DEC-123）可为平台操作人或空。缺省为 userId。 */
  readonly actorUserId?: string | null;
  /**
   * 审批中编辑的授权记录收集口（第 4 轮 P2-2）：适配器把首次编辑用于授权的“改前 / 改后”整行写进来，路由把它存进命令台账
   * 的结果体；同键重放时按当前权限逐侧重判，不能拿重放时的当前行同时当新旧两侧。其他业务不用，未注入时不收集。
   */
  readonly editRecords?: unknown[];
  /** 系统代发（BE-15a 自动转正）：发起人由规则配置，发起日志 detail 带 systemProxy（R2e7“提交（系统代发）”）。 */
  readonly systemProxy?: boolean;
}

export function actorOf(ctx: ApprovalContext): string | null {
  return ctx.actorUserId === undefined ? ctx.userId : ctx.actorUserId;
}

/**
 * 系统调度（SYSTEM_USER_ID，不是任何租户的成员）代表业务动作调用审批动作时的受信上下文：按系统接管口径跳过操作人账号
 * 有效性检查，审计 / 日志的操作人记为空；其他身份原样返回，仍做账号检查。离职生效取消在途任职 / 合同申请共用。
 */
export function schedulerAwareContext<C extends ApprovalContext>(ctx: C): C {
  return ctx.userId === SYSTEM_USER_ID && ctx.actorUserId === undefined ? { ...ctx, actorUserId: null } : ctx;
}

export type Row = Record<string, unknown>;

export function rowsOf<T = Row>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

/** 机器可读的审批错误原因放在 details.reason，客户端不解析中文文案（AGENTS §10「错误」）。 */
export function approvalError(code: ErrorCode, reason: string, message: string, extra: Row = {}): AppError {
  return new AppError(code, message, { reason, ...extra });
}

export function assertRevision(expected: number, actual: number): void {
  if (expected !== actual) {
    throw new AppError('REVISION_CONFLICT', '审批数据已变更，请刷新后显式重提', { expected, actual });
  }
}

function changed(before: Row | null, after: Row | null): string[] {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  return [...keys].filter((key) => JSON.stringify(before?.[key]) !== JSON.stringify(after?.[key]));
}

/** 字段级审计 + outbox 事件，与业务写入同事务（AGENTS §10「审计」「事件」）。 */
export async function auditApproval(
  tx: Tx,
  ctx: ApprovalContext,
  entry: {
    action: string;
    objectType: string;
    objectId: string;
    before: Row | null;
    after: Row | null;
    afterOnly?: readonly string[];
  },
): Promise<void> {
  const keys = changed(entry.before, entry.after);
  const { afterOnly } = entry;
  const pick = (value: Row | null, fields: readonly string[] = keys) =>
    value ? Object.fromEntries(fields.map((key) => [key, value[key] ?? null])) : null;
  await recordAudit(tx, {
    tenantId: ctx.tenantId,
    actorUserId: actorOf(ctx),
    action: entry.action,
    objectType: entry.objectType,
    objectId: entry.objectId,
    before: pick(entry.before, afterOnly ? keys.filter((key) => !afterOnly.includes(key)) : keys),
    after: pick(entry.after),
    commandId: ctx.commandId,
    occurredAt: ctx.now,
  });
}

export async function emitOutbox(
  tx: Tx,
  ctx: ApprovalContext,
  event: { objectType: string; objectId: string; eventType: string; revision: number },
): Promise<void> {
  await tx.execute(sql`INSERT INTO approval_outbox
    (id,tenant_id,object_type,object_id,event_type,revision,command_id,created_at)
    VALUES (${randomUUID()},${ctx.tenantId},${event.objectType},${event.objectId}::uuid,${event.eventType},
      ${event.revision},${ctx.commandId},${ctx.now.toISOString()})`);
}
