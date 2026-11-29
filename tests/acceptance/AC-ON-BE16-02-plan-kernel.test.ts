import {
  canRestartIntegrationPlan,
  canTerminateIntegrationPlan,
  integrationCarriedTaskKeys,
  integrationPlanAfterSettle,
  integrationReminderDays,
  integrationTaskStartStatus,
} from '@italent/domain';
import { describe, expect, it } from 'vitest';

describe('AC-ON-BE16-02 融入计划状态内核（纯函数）', () => {
  it('开始日期已到的任务立即进行中，未到的待开启', () => {
    expect(integrationTaskStartStatus('2026-11-21', '2026-11-21')).toBe('open');
    expect(integrationTaskStartStatus('2026-11-20', '2026-11-21')).toBe('open');
    expect(integrationTaskStartStatus('2026-11-22', '2026-11-21')).toBe('scheduled');
  });

  it('有效提醒天数：任务继承方案，方案关闭或缺省为 0', () => {
    expect(integrationReminderDays({ mode: 'inherit' }, { mode: 'on', days: 3 })).toBe(3);
    expect(integrationReminderDays({ mode: 'inherit' }, { mode: 'off' })).toBe(0);
    expect(integrationReminderDays({ mode: 'inherit' }, undefined)).toBe(0);
    expect(integrationReminderDays({ mode: 'on', days: 2 }, { mode: 'off' })).toBe(2);
    expect(integrationReminderDays({ mode: 'off' }, { mode: 'on', days: 5 })).toBe(0);
  });

  it('只能撤销进行中计划，只能重新发起已终止计划', () => {
    expect(['active', 'completed', 'terminated'].map((s) => canTerminateIntegrationPlan(s as 'active'))).toEqual([
      true,
      false,
      false,
    ]);
    expect(['active', 'completed', 'terminated'].map((s) => canRestartIntegrationPlan(s as 'active'))).toEqual([
      false,
      false,
      true,
    ]);
  });

  it('全部任务完成才完成计划；空计划不会自动完成', () => {
    expect(integrationPlanAfterSettle(['completed', 'completed'])).toBe('completed');
    expect(integrationPlanAfterSettle(['completed', 'open'])).toBe('active');
    expect(integrationPlanAfterSettle([])).toBe('active');
  });

  it('重新发起只保留已完成任务的稳定标识', () => {
    const kept = integrationCarriedTaskKeys([
      { taskKey: 'a', status: 'completed' },
      { taskKey: 'b', status: 'terminated' },
      { taskKey: 'c', status: 'scheduled' },
    ]);
    expect([...kept]).toEqual(['a']);
  });
});
