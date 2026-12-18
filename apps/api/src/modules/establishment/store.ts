import {
  eq,
  establishmentNotifications,
  establishmentOutbox,
  establishmentSettings,
  type EstablishmentCapacityConflict,
  type Tx,
} from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { lockOrganizationSettings } from '../org/locks.js';
import { AppError } from '../../errors.js';
import { validIsoDate } from '../org/read-model.js';
import { ensureDefaultScheme } from './default-scheme.js';
import { recordAudit } from '../../audit/record.js';
import type { EstablishmentGroupCollector } from './group-collector.js';

export interface CapacityScopeTarget {
  readonly operation: 'create' | 'update';
  readonly id?: string;
  readonly orgId: string;
  readonly linked?: boolean;
}

export interface EstablishmentContext {
  readonly tenantId: string;
  readonly userId: string | null;
  readonly timezone: string;
  readonly now: Date;
  readonly commandId: string;
  readonly expectedRevision: number;
  /** 组织调整执行器调用时带本单 ID：编制审计标 `trigger = org-adjustment:<id>`（R2-T08 §5.7）。 */
  readonly orgAdjustmentId?: string;
  /** 组织调整执行组的编制收集器（§5.8）：组内写入登记在此，提交前一次性校验。 */
  readonly orgAdjustmentGroup?: EstablishmentGroupCollector;
  readonly authorizeCapacityLookup?: (tx: Tx, orgId: string) => Promise<void>;
  readonly authorizeCapacityScope?: (tx: Tx, target: CapacityScopeTarget) => Promise<void>;
  /**
   * 当前操作人能否在错误提示里看到该方案的名称：方案详情查看范围命中且名称字段可读（DEC-121）。
   * 未注入（内部可信端口、无授权器）按不可见处理，提示不带名称。
   */
  readonly canDiscloseSchemeName?: (tx: Tx, schemeId: string) => Promise<boolean>;
  readonly authorizeCapacity?: (
    tx: Tx,
    change: CapacityScopeTarget & {
      readonly payload: Readonly<Record<string, unknown>>;
    },
  ) => Promise<void>;
}

export type CapacityScopeChecks = Required<
  Pick<EstablishmentContext, 'authorizeCapacityLookup' | 'authorizeCapacityScope'>
>;

/** 容量、方案、占编和复制共用租户锁，避免“分别合法、合起来超编”的并发写入。 */
export async function lockEstablishment(
  tx: Tx,
  ctx: EstablishmentContext,
  options: { initializeDefault?: boolean } = {},
): Promise<void> {
  // 全局 org → establishment 顺序见 org/locks.ts；预检、落地、重试、编制携带不得各自倒序。
  await lockOrganizationSettings(tx, ctx.tenantId);
  await tx.insert(establishmentSettings).values({ tenantId: ctx.tenantId }).onConflictDoNothing();
  await tx.select().from(establishmentSettings).where(eq(establishmentSettings.tenantId, ctx.tenantId)).for('update');
  if (options.initializeDefault !== false) await ensureDefaultScheme(tx, ctx);
}

export function assertRevision(expected: number, actual: number): void {
  if (expected !== actual) {
    throw new AppError('REVISION_CONFLICT', '编制已被他人修改，请刷新后显式重提', { expected, actual });
  }
}

export function invalid(field: string, message: string): AppError {
  return new AppError('VALIDATION_FAILED', message, { fields: { [field]: message } });
}

export function businessDate(value: string, field = 'effectiveDate'): string {
  if (typeof value !== 'string' || !validIsoDate(value)) throw invalid(field, '业务日期必须为合法 YYYY-MM-DD');
  return value;
}

export function today(ctx: EstablishmentContext): string {
  return tenantLocalDate(ctx.now, ctx.timezone);
}

export function nonnegative(value: number | null | undefined, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
    throw invalid(field, '编制必须为非负整数');
  }
  return value;
}

export function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

export async function audit(
  tx: Tx,
  ctx: EstablishmentContext,
  action: string,
  objectType: string,
  objectId: string,
  before: unknown,
  after: unknown,
): Promise<void> {
  // 与职位 / 任职审计同口径：组织调整触发的写入在 after 上标来源（R2-T08 §5.7）
  const tagged =
    ctx.orgAdjustmentId && after && typeof after === 'object' && !Array.isArray(after)
      ? { ...after, trigger: `org-adjustment:${ctx.orgAdjustmentId}` }
      : after;
  await recordAudit(tx, {
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action,
    objectType,
    objectId,
    before,
    after: tagged,
    commandId: ctx.commandId,
    occurredAt: ctx.now,
  });
  await tx.insert(establishmentOutbox).values({
    tenantId: ctx.tenantId,
    eventType: action,
    objectId,
    payload: { objectType, before, after: tagged, commandId: ctx.commandId },
    createdAt: ctx.now,
  });
}

export async function notify(
  tx: Tx,
  ctx: EstablishmentContext,
  reason: string,
  reference: {
    jobId?: string;
    movementId?: string;
    attempt: number;
    recipientUserId?: string | null;
    reasonDetail?: EstablishmentCapacityConflict | null;
  },
): Promise<void> {
  const [notice] = await tx
    .insert(establishmentNotifications)
    .values({ tenantId: ctx.tenantId, recipientUserId: ctx.userId, reason, ...reference, createdAt: ctx.now })
    .returning();
  if (!notice) throw new AppError('SERVICE_UNAVAILABLE', '无法生成编制通知');
  await audit(tx, ctx, 'establishment.notification.queued', 'establishment-notification', notice.id, null, notice);
}
