import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDb } from '@italent/testkit';
import { installSpecialist, limitPlanFields, specialistClient } from './support/integration-plans-identity.js';
import { ports, world as buildWorld, type World } from './support/integration-plans-world.js';
import { uniqueSuffix } from './support/unique.js';
import type { InstalledProfile } from '../../apps/api/src/modules/permission/standard-profiles.js';

const database = useTestDb();

// 业务值：阶段名称走 name、原任务引用走 id；提醒天数、分类等没有对应授权口径的配置值，受限身份一律省略。
const VALUE_KEYS = [
  'carriedFromTaskId',
  'stageName',
  'reminderDays',
  'category',
  'origin',
  'reminder',
  'employeeVisible',
];
const STAGE_NAME = 'ZZ_BE16_第一阶段';

function keysDeep(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => keysDeep(item, found));
  else if (value && typeof value === 'object')
    for (const [key, child] of Object.entries(value)) {
      found.add(key);
      keysDeep(child, found);
    }
  return found;
}

describe('AC-ON-BE16-02 第 3 轮 P2-3 计划详情按现有字段权裁剪业务值（真实授权器）', () => {
  let w: World;
  let profile: InstalledProfile;
  let carriedFrom: string;
  let reissuedId: string;
  beforeAll(async () => {
    w = await buildWorld(database, 'ZZ_BE16_R3_FIELDS');
    profile = await installSpecialist(w);
    const cycle = await w.staff(`ZZ_BE16_重发_${uniqueSuffix()}`, w.orgA);
    const plan = await w.start(cycle, w.orgA);
    const target = (await w.taskRows(plan.id)).find(({ status }) => status === 'open')!;
    carriedFrom = target.id;
    await w.run(async (tx) =>
      (await ports()).settleIntegrationTask(tx, w.ctx(target.revision), target.id, { score: 'ok' }),
    );
    await w.run(async (tx) => (await ports()).terminateIntegrationPlan(tx, w.ctx(1), plan.id));
    reissuedId = (await w.run(async (tx) => (await ports()).restartIntegrationPlan(tx, w.ctx(2), plan.id))).id;
  });
  const detail = async (get: Awaited<ReturnType<typeof specialistClient>>) => {
    const response = await get(`/plans/${reissuedId}`);
    expect(response.status, await response.clone().text()).toBe(200);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 响应体按用例断言
    return (await response.json()) as Record<string, any>;
  };

  it('仅授 status 字段权：阶段名称、原任务引用、提醒配置等业务值一律不出现', async () => {
    await limitPlanFields(w, profile, ['status']);
    const body = await detail(await specialistClient(w, profile));
    const keys = keysDeep(body);
    for (const key of VALUE_KEYS) expect(keys.has(key), key).toBe(false);
    expect(JSON.stringify(body)).not.toContain(carriedFrom);
    expect(JSON.stringify(body)).not.toContain(STAGE_NAME);
    expect(body.tasks.map((task: Record<string, unknown>) => task.status).sort()).toEqual([
      'completed',
      'open',
      'scheduled',
    ]);
    // 任务行只剩有授权的 status；其余键均不存在。
    for (const task of body.tasks) expect(Object.keys(task)).toEqual(['status']);
  });

  it('只加授 id：原任务引用出现，阶段名称仍省略；只加授 name：阶段名称出现，原任务引用仍省略', async () => {
    await limitPlanFields(w, profile, ['status', 'id']);
    const withId = await detail(await specialistClient(w, profile));
    const carried = withId.tasks.find((task: Record<string, unknown>) => task.status === 'completed');
    expect(carried.carriedFromTaskId).toBe(carriedFrom);
    expect(keysDeep(withId).has('stageName')).toBe(false);

    await limitPlanFields(w, profile, ['status', 'name']);
    const withName = await detail(await specialistClient(w, profile));
    expect(withName.tasks.every((task: Record<string, unknown>) => task.stageName === STAGE_NAME)).toBe(true);
    expect(keysDeep(withName).has('carriedFromTaskId')).toBe(false);
  });

  it('授 status、id、name：阶段名称与原任务引用可见，无授权口径的提醒配置仍省略', async () => {
    await limitPlanFields(w, profile, ['status', 'id', 'name']);
    const body = await detail(await specialistClient(w, profile));
    const carried = body.tasks.find((task: Record<string, unknown>) => task.status === 'completed');
    expect(carried).toMatchObject({ carriedFromTaskId: carriedFrom, stageName: STAGE_NAME });
    const keys = keysDeep(body);
    for (const key of ['reminderDays', 'category', 'reminder', 'employeeVisible'])
      expect(keys.has(key), key).toBe(false);
  });
});
