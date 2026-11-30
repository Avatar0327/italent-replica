/**
 * 准备事项的手动发起 / 催办（R2-T01 §8；16a-3b1）。定时发起与自动催办的生产注册归 16a-3b2，本片不含。
 * 通知只登记站内待发（pending）；重复调用由通知键去重，不多发。锁序与发起内核一致：员工 → 业务头 → 阶段 → 任务。
 */
import { and, eq, inArray, onboardingPreparationTasks as tasks, type Tx } from '@italent/db';
import { lockPendingEntry } from '../employment/employee-status.js';
import { entryCaseContext } from '../employment/entry-case.js';
import { entryLifecyclePort, type EntryCaseWriteRef } from '../employment/onboarding-entry-port.js';
import type { EmploymentContext } from '../employment/types.js';
import { launchEntryPreparations } from './preparation-launch.js';
import { notifyOpenAssignees } from './preparation-notify.js';

type Receipt = { itemId: string; taskId?: string; revision?: number; status: string; code?: string };

/** 发起后给已开启任务的当前办理人登记待办通知；同任务同接收人只登记一次。 */
async function notifyOpened(tx: Tx, ctx: EmploymentContext, receipts: readonly Receipt[]) {
  const opened = receipts.filter((receipt) => receipt.status === 'open' && receipt.taskId);
  if (!opened.length) return;
  const rows = await tx
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, ctx.tenantId),
        inArray(
          tasks.id,
          opened.map((receipt) => receipt.taskId!),
        ),
      ),
    );
  for (const task of rows) await notifyOpenAssignees(tx, entryCaseContext(ctx), task, 'todo');
}

export async function startEntryPreparations(
  tx: Tx,
  ctx: EmploymentContext,
  ref: EntryCaseWriteRef,
  mode: 'auto' | 'manual',
  itemIds?: readonly string[],
) {
  const receipts = await launchEntryPreparations(tx, ctx, ref, mode, itemIds);
  await notifyOpened(tx, ctx, receipts);
  return receipts;
}

/** 手动催办：只催已开启（待办）的任务，以命令 ID 为周期，重放同命令不重复登记。 */
export async function remindEntryPreparations(
  tx: Tx,
  ctx: EmploymentContext,
  ref: EntryCaseWriteRef,
  itemIds: readonly string[],
): Promise<Receipt[]> {
  await lockPendingEntry(tx, { ...ctx, expectedRevision: ref.businessRevision }, ref.businessId);
  const stage = await entryLifecyclePort().lockForWrite(tx, entryCaseContext(ctx), ref, ['pending']);
  const rows = await tx
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, ctx.tenantId),
        eq(tasks.caseId, stage.id),
        inArray(tasks.itemId, [...itemIds]),
        eq(tasks.status, 'open'),
      ),
    )
    .for('update');
  const byItem = new Map(rows.map((row) => [row.itemId, row]));
  const receipts: Receipt[] = [];
  for (const itemId of itemIds) {
    const task = byItem.get(itemId);
    if (!task) {
      receipts.push({ itemId, status: 'failed', code: 'PREPARATION_NOT_OPEN' });
      continue;
    }
    // 手动催办周期键带 cmd: 前缀，3b2 自动催办用 day: 前缀，两者不相撞（§8）
    await notifyOpenAssignees(tx, entryCaseContext(ctx), task, 'urge', `cmd:${ctx.commandId}`);
    receipts.push({ itemId, taskId: task.id, revision: task.revision, status: 'reminded' });
  }
  return receipts;
}
