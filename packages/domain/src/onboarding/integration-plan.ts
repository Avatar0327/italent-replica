/**
 * R2-T01 §7.2 融入计划与任务的状态规则（纯函数）。
 * 计划 active → completed / terminated；任务 scheduled → open → completed，计划终止时未完成任务一并 terminated。
 */
export type IntegrationPlanStatus = 'active' | 'completed' | 'terminated';
export type IntegrationTaskStatus = 'scheduled' | 'open' | 'completed' | 'terminated';
export type IntegrationReminder =
  { readonly mode: 'inherit' } | { readonly mode: 'off' } | { readonly mode: 'on'; readonly days: number };

/** 开始日期已到（含当天）的任务立即未完成；其余等 06:30 之后的调度开启。日期为租户业务日 YYYY-MM-DD。 */
export function integrationTaskStartStatus(startOn: string, today: string): 'open' | 'scheduled' {
  return startOn <= today ? 'open' : 'scheduled';
}

/** 冻结到任务上的有效提醒天数：0 表示关闭。任务级“继承”取方案值，方案未开启则为关闭。 */
export function integrationReminderDays(task: IntegrationReminder, scheme: IntegrationReminder | undefined): number {
  const own = task.mode === 'inherit' ? scheme : task;
  return own?.mode === 'on' ? own.days : 0;
}

/** 撤销只对进行中计划生效；已完成的计划不允许撤销（§7.2）。 */
export function canTerminateIntegrationPlan(status: IntegrationPlanStatus): boolean {
  return status === 'active';
}

/** 重新发起针对已终止的计划；进行中必须先撤销，已完成无需重发。 */
export function canRestartIntegrationPlan(status: IntegrationPlanStatus): boolean {
  return status === 'terminated';
}

/** 计划内全部任务完成才成为已完成；终止的任务不计入（计划已终止时不会走到这里）。 */
export function integrationPlanAfterSettle(tasks: readonly IntegrationTaskStatus[]): IntegrationPlanStatus {
  return tasks.length > 0 && tasks.every((status) => status === 'completed') ? 'completed' : 'active';
}

/** 重新发起时，已完成任务按方案任务稳定标识保留，其余任务重新开出。 */
export function integrationCarriedTaskKeys(
  tasks: readonly { readonly taskKey: string; readonly status: IntegrationTaskStatus }[],
): ReadonlySet<string> {
  return new Set(tasks.filter(({ status }) => status === 'completed').map(({ taskKey }) => taskKey));
}
