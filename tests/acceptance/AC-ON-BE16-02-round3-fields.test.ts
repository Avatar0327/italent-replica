import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDb } from '@italent/testkit';
import { bootstrapTenantAdmin } from '../../apps/api/src/modules/permission/platform.js';
import { installSpecialist, limitPlanFields, specialistClient } from './support/integration-plans-identity.js';
import { base, now, ports, world as buildWorld, type World } from './support/integration-plans-world.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';
import type { InstalledProfile } from '../../apps/api/src/modules/permission/standard-profiles.js';

const database = useTestDb();

// 阶段名称走 name、原任务引用走 id；人事专员没有方案和任务池设置权。
const VALUE_KEYS = [
  'carriedFromTaskId',
  'stageName',
  'reminderDays',
  'category',
  'origin',
  'reminder',
  'employeeVisible',
  'poolTaskId',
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

  it('授 status、id、name：阶段名称与原任务引用可见，无设置权的提醒配置仍省略', async () => {
    await limitPlanFields(w, profile, ['status', 'id', 'name']);
    const body = await detail(await specialistClient(w, profile));
    const carried = body.tasks.find((task: Record<string, unknown>) => task.status === 'completed');
    expect(carried).toMatchObject({ carriedFromTaskId: carriedFrom, stageName: STAGE_NAME });
    const keys = keysDeep(body);
    for (const key of ['reminderDays', 'category', 'reminder', 'employeeVisible'])
      expect(keys.has(key), key).toBe(false);
  });

  it('F-087〔21〕只授 id 时单阶段快照不返回阶段键，只授 name 时两处阶段键一致', async () => {
    const get = await specialistClient(w, profile);
    const rows = await w.taskRows(reissuedId);
    const stageKey = rows[0]!.stageKey;
    expect(new Set(rows.map((row) => row.stageKey))).toEqual(new Set([stageKey]));
    await limitPlanFields(w, profile, ['id']);
    const hidden = await detail(get);
    expect(hidden.snapshot.stages).toHaveLength(1);
    expect(hidden.snapshot.stages[0].tasks).toHaveLength(3);
    for (const task of hidden.snapshot.stages[0].tasks) expect(task).toEqual({ id: expect.any(String) });
    expect(keysDeep(hidden).has('stageKey')).toBe(false);
    expect(hidden.snapshot.stages[0]).not.toHaveProperty('id');
    expect(JSON.stringify(hidden)).not.toContain(stageKey);

    await limitPlanFields(w, profile, ['name']);
    const visible = await detail(get);
    expect(visible.snapshot.stages[0]).toMatchObject({ id: stageKey, name: STAGE_NAME });
    for (const task of visible.tasks) expect(task.stageKey).toBe(stageKey);
    for (const task of visible.snapshot.stages[0].tasks) expect(task).not.toHaveProperty('id');
  });

  it('F-087〔21〕无融入字段权时每项为空，逐项授予日期、说明、版本及办理人后按层级披露', async () => {
    await limitPlanFields(w, profile, []);
    const get = await specialistClient(w, profile);
    const hidden = await detail(get);
    expect(hidden.tasks).toEqual([{}, {}, {}]);
    expect(hidden.snapshot).toEqual({ stages: [{ tasks: [{}, {}, {}] }] });
    const fields = ['completedAt', 'description', 'dueOn', 'revision', 'startOn'];
    await limitPlanFields(w, profile, [...fields, 'assignees']);
    const visible = await detail(get);
    for (const task of visible.tasks) expect(Object.keys(task).sort()).toEqual(fields);
    for (const task of visible.snapshot.stages[0].tasks)
      expect(Object.keys(task).sort()).toEqual(['assignee', 'due', 'start']);
  });

  it('F-087〔21〕融入字段不受限也须单独核设置权，方案和任务池互不替代', async () => {
    const read = async (grant: string) => {
      const api = tenantApi(w.db, {
        clock: () => now,
        authorize: ({ action, resource, fields }) => {
          if (!grant) return action !== 'admin.other_settings';
          if (action === 'object.view' && resource === 'TenantBase.EmploymentSettings')
            return !!fields?.includes(grant);
          return true;
        },
      });
      return w.json(await w.get(`/plans/${reissuedId}`, api));
    };
    const denied = keysDeep(await read(''));
    for (const key of ['category', 'reminderDays', 'reminder', 'poolTaskId', 'employeeVisible'])
      expect(denied.has(key), key).toBe(false);
    const pool = await read('integrationTaskPool');
    expect(pool.tasks[0].category).toBe('probation_assessment');
    expect(keysDeep(pool).has('reminder')).toBe(false);
    expect(keysDeep(pool).has('reminderDays')).toBe(false);
    const scheme = await read('integrationSchemes');
    expect(scheme.tasks[0].reminderDays).toBe(3);
    expect(keysDeep(scheme).has('category')).toBe(false);
  });
});

it('AC-ON-BE16-02 F-087〔21〕方案归档后同一管理员仍可读计划冻结配置，方案点查仍不可见', async () => {
  const w = await buildWorld(database, 'ZZ_BE16_F087_21_ARCHIVE');
  const profile = await installSpecialist(w);
  const get = await specialistClient(w, profile);
  await bootstrapTenantAdmin(w.db, { tenantId: w.tenantId, userId: get.userId }, cmd());
  const plan = await w.start(await w.staff('ZZ_BE16_冻结配置', w.orgA), w.orgA);
  const path = `/schemes/${w.schemeA.id}`;
  const read = async () => w.json(await get(`/plans/${plan.id}`));
  const api = tenantApi(w.db, { authorize: undefined, clock: () => now });
  const actor = { tenant: w.tenantId, user: get.userId };
  const edit = await api.request('PATCH', base + path, {
    ...actor,
    ifMatch: w.schemeA.revision,
    body: { reminder: { mode: 'on', days: 7 } },
  });
  expect(edit.status).toBe(200);
  const current = await w.json(await get(path));
  expect(current.reminder.days).toBe(7);
  const before = await read();
  expect(before.snapshot.reminder).toEqual({ mode: 'on', days: 3 });
  expect(before.tasks).toHaveLength(3);
  for (const task of before.tasks) expect(task.reminderDays).toBe(3);
  for (const task of before.snapshot.stages[0].tasks)
    expect(task).toMatchObject({
      poolTaskId: expect.any(String),
      employeeVisible: true,
      reminder: { mode: 'inherit' },
    });

  const archive = await api.request('DELETE', base + path, { ...actor, ifMatch: current.revision });
  expect(archive.status).toBe(204);
  expect((await get(path)).status).toBe(404);
  const after = await read();
  expect(after.snapshot).toEqual(before.snapshot);
  expect(after.tasks).toEqual(before.tasks);
});

it('AC-ON-BE16-02 F-087〔21〕真实身份：提醒读改须有设置权，冻结任务配置还须满足方案范围', async () => {
  const w = await buildWorld(database, 'ZZ_BE16_F087_21');
  const profile = await installSpecialist(w);
  const { id } = await w.start(await w.staff('ZZ_BE16_任务字段', w.orgA), w.orgA);
  await limitPlanFields(w, profile, ['status']);
  const get = await specialistClient(w, profile);
  const path = `/schemes/${w.schemeA.id}`;
  const api = tenantApi(w.db, { authorize: undefined, clock: () => now });
  const patch = () =>
    api.request('PATCH', base + path, {
      tenant: w.tenantId,
      user: get.userId,
      ifMatch: 1,
      body: { reminder: { mode: 'on', days: 7 } },
    });
  expect((await get(path)).status).toBe(403);
  expect((await patch()).status).toBe(403);
  const read = async (planId = id) => w.json(await get(`/plans/${planId}`));
  expect((await read()).tasks[0]).toEqual({ status: 'open' });
  await bootstrapTenantAdmin(w.db, { tenantId: w.tenantId, userId: get.userId }, cmd());
  expect(await w.json(await get(path))).toMatchObject({ revision: 1, reminder: { days: 3 } });
  expect((await patch()).status).toBe(200);
  expect((await w.json(await get(path))).reminder.days).toBe(7);
  const frozen = await read();
  expect(frozen.snapshot.reminder).toEqual({ mode: 'on', days: 3 });
  for (const task of frozen.tasks)
    expect(task).toEqual({ status: expect.any(String), category: 'probation_assessment', reminderDays: 3 });
  for (const task of frozen.snapshot.stages[0].tasks)
    expect(task).toEqual({ poolTaskId: expect.any(String), employeeVisible: true, reminder: { mode: 'inherit' } });
  const moved = await w.api.request('PATCH', base + path, { ...w.as, ifMatch: 2, body: { orgIds: [w.orgA, w.orgB] } });
  expect(moved.status).toBe(200);
  expect((await get(path)).status).toBe(404);
  const outside = await read();
  const wide = await w.start(await w.staff('ZZ_BE16_跨组织方案', w.orgA), w.orgA);
  const back = await w.api.request('PATCH', base + path, { ...w.as, ifMatch: 3, body: { orgIds: [w.orgA] } });
  expect(back.status).toBe(200);
  expect((await get(path)).status).toBe(200);
  for (const plan of [outside, await read(wide.id)]) {
    const keys = keysDeep(plan);
    for (const key of ['reminderDays', 'reminder', 'employeeVisible', 'poolTaskId'])
      expect(keys.has(key), key).toBe(false);
  }
});
