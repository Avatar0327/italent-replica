/**
 * 准备办理通知（R2-T01 §8）：只登记站内通知（pending），外发由投递适配器负责；没有适配器就不显示“已发送”。
 * 通知键 = 稳定对象 + 种类 + 周期（或显式命令）+ 接收人；调用方持任务锁，登记前按键查重，重复调度不多发。
 */
import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import { isActiveAccount } from '../approval/resolver.js';
import { rowsOf } from '../employment/read-model.js';
import type { EntryLifecycleContext } from '../employment/onboarding-entry-port.js';

export const PREPARATION_BUSINESS = 'onboarding_preparation';
export type PreparationNoticeKind = 'todo' | 'urge' | 'message';

export interface PreparationNotice {
  readonly taskId: string;
  readonly userId: string;
  readonly kind: PreparationNoticeKind;
  /** 周期键：todo 无周期；自动催办用业务日；改期 / 撤销消息用任务版本；手动催办用命令 ID。 */
  readonly period?: string;
  readonly templateCode: string;
  readonly payload?: Record<string, unknown>;
}

/** 返回是否新登记；接收人无有效账号、同键已登记都返回 false，不伪造接收人。 */
export async function notifyPreparation(tx: Tx, ctx: EntryLifecycleContext, notice: PreparationNotice) {
  const key = ['prep', notice.kind, notice.taskId, notice.period ?? '', notice.userId].join(':');
  if (!(await isActiveAccount(tx, ctx.tenantId, notice.userId))) return false;
  const [same] = rowsOf(
    await tx.execute(sql`SELECT 1 FROM approval_notifications WHERE tenant_id=${ctx.tenantId}
      AND business_type=${PREPARATION_BUSINESS} AND business_id=${notice.taskId}::uuid
      AND recipient_user_id=${notice.userId}::uuid AND payload->>'key'=${key} LIMIT 1`),
  );
  if (same) return false;
  await tx.execute(sql`INSERT INTO approval_notifications
    (id,tenant_id,business_type,business_id,task_id,recipient_user_id,kind,channel,template_code,payload,
      command_id,created_at)
    VALUES (${randomUUID()},${ctx.tenantId},${PREPARATION_BUSINESS},${notice.taskId}::uuid,${notice.taskId}::uuid,
      ${notice.userId}::uuid,${notice.kind},'inbox',${notice.templateCode},
      ${JSON.stringify({ ...notice.payload, key })}::jsonb,${ctx.commandId},${ctx.now.toISOString()})`);
  return true;
}

export async function openAssignees(tx: Tx, tenantId: string, taskId: string) {
  return rowsOf<{ userId: string }>(
    await tx.execute(sql`SELECT user_id AS "userId" FROM onboarding_preparation_assignees
      WHERE tenant_id=${tenantId} AND task_id=${taskId}::uuid AND status='open' ORDER BY user_id`),
  ).map((row) => row.userId);
}

/** 通知当前未完成的办理人（待办开启 / 催办）。 */
export async function notifyOpenAssignees(
  tx: Tx,
  ctx: EntryLifecycleContext,
  task: { id: string; formSnapshot: { name: string } },
  kind: 'todo' | 'urge',
  period?: string,
) {
  for (const userId of await openAssignees(tx, ctx.tenantId, task.id))
    await notifyPreparation(tx, ctx, {
      taskId: task.id,
      userId,
      kind,
      ...(period === undefined ? {} : { period }),
      templateCode: `onboarding_preparation_${kind}`,
      payload: { name: task.formSnapshot.name },
    });
}
