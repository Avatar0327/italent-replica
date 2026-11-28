/**
 * 待入职记录编辑后的准备事项联动（R2-T01 §6.1，16a-3b 第 2 轮 P2-1）。
 * 订阅 employment 的待入职来源事件（entry-source-events.ts）：在编辑的同一事务里（员工、业务头已锁）重算
 * 未完成准备项——匹配事实（部门等）移出规则范围的任务关闭并通知原办理人；仍匹配的待办重新解析办理人，
 * 旧办理人被回收、新办理人收到待办。已办理的任务保持历史事实；其余编辑（事实未变）不动任务版本，不打断 If-Match。
 */
import { and, eq, onboardingEntryCases as cases, onboardingPreparationTasks as tasks, sql, type Tx } from '@italent/db';
import type { ESignSourceEvent, ESignSourceEventContext } from '@italent/domain';
import { isPendingEntryRecord } from '../employment/employee-status.js';
import { loadEmploymentRecord } from '../employment/read-model.js';
import type { EntryLifecycleContext } from '../employment/onboarding-entry-port.js';
import { resolvePreparationAssignees } from './preparation-launch-assignees.js';
import {
  matchesPreparationRule,
  preparationDay,
  preparationFacts,
  updatePreparationTask,
} from './preparation-launch-state.js';
import { notifyPreparation, openAssignees } from './preparation-notify.js';

export async function reconcileEntryPreparations(tx: Tx, ctx: ESignSourceEventContext, event: ESignSourceEvent) {
  if (event.source !== 'entry' || event.change !== 'changed') return;
  const [stage] = await tx
    .select()
    .from(cases)
    .where(
      and(eq(cases.tenantId, ctx.tenantId), eq(cases.currentBusinessId, event.sourceId), eq(cases.state, 'pending')),
    )
    .for('update');
  if (!stage) return;
  // 事实变化后欠缺的事项可能已匹配新规则：清当日扫描标记，由定时发起补发（P2-6）
  await tx
    .update(cases)
    .set({ prepCheckedOn: null, prepRetryAt: null, prepFailures: 0 })
    .where(and(eq(cases.tenantId, ctx.tenantId), eq(cases.id, stage.id)));
  const actor: EntryLifecycleContext = { ...ctx };
  const day = preparationDay(actor);
  const record = await loadEmploymentRecord(tx, ctx.tenantId, stage.currentBusinessId, day);
  const facts = record && isPendingEntryRecord(record) ? await preparationFacts(tx, actor, record) : null;
  const unfinished = await tx
    .select()
    .from(tasks)
    .where(
      and(eq(tasks.tenantId, ctx.tenantId), eq(tasks.caseId, stage.id), sql`${tasks.status} IN ('scheduled','open')`),
    )
    .orderBy(tasks.id)
    .for('update');
  for (const task of unfinished) {
    const matched = record && facts && matchesPreparationRule(task.ruleSnapshot, facts);
    const before = task.status === 'open' ? await openAssignees(tx, ctx.tenantId, task.id) : [];
    const resolved =
      matched && task.status === 'open'
        ? await resolvePreparationAssignees(tx, record, day, task.ruleSnapshot.assignees)
        : { users: undefined };
    const closing = !matched || (task.status === 'open' && !resolved.users);
    const users = closing ? [] : (resolved.users ?? []);
    if (!closing && task.status === 'scheduled') continue;
    if (!closing && users.length === before.length && users.every((id) => before.includes(id))) continue;
    await updatePreparationTask(
      tx,
      actor,
      stage,
      task,
      closing ? 'closed' : 'open',
      users,
      closing ? 'close' : 'rebase',
    );
    const name = task.formSnapshot.name;
    const note = (userId: string, templateCode: string, kind: 'todo' | 'message') =>
      notifyPreparation(tx, actor, {
        taskId: task.id,
        userId,
        kind,
        period: `e${event.revision ?? 0}`,
        templateCode,
        payload: { name },
      });
    for (const userId of before.filter((id) => !users.includes(id)))
      await note(userId, 'onboarding_preparation_closed', 'message');
    for (const userId of users.filter((id) => !before.includes(id)))
      await note(userId, 'onboarding_preparation_todo', 'todo');
  }
}
