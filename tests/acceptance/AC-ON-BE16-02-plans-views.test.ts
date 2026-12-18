import { randomUUID } from 'node:crypto';
import { auditEvents, eq, onboardingIntegrationPlans } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { integrationDate } from '../../apps/api/src/modules/onboarding/integration-schemes-input.js';
import { bootstrapTenantAdmin } from '../../apps/api/src/modules/permission/platform.js';
import { auditApi } from './AC-AUD-support.js';
import { installSpecialist, limitPlanFields, specialistClient } from './support/integration-plans-identity.js';
import {
  base,
  day,
  EMPLOYMENT,
  entry,
  now,
  PLAN,
  ports,
  restricted,
  restrictedAuthorizer,
  world as buildWorld,
  type World,
} from './support/integration-plans-world.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const world = (label: string) => buildWorld(database, label);

describe('AC-ON-BE16-02 融入视图路由与权限（无计划数据）', () => {
  let w: World;
  beforeAll(async () => {
    w = await world('ZZ_BE16_ROUTES');
  });

  it('五个视图在没有计划时可读：计数全为 0，已发起为空，响应不可缓存', async () => {
    const ok = await w.get('/views');
    expect(ok.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await w.json(ok)).toEqual({
      counts: { initiated: 0, 'due-soon': 0, overdue: 0, tasks: 0, 'not-started': 0 },
    });
    expect(await w.json(await w.get('/views/initiated'))).toEqual({ items: [], total: 0 });
  });

  it('未知视图与未知筛选参数返回 400', async () => {
    expect((await w.get('/views/unknown')).status).toBe(400);
    expect((await w.get('/views/tasks?foo=1')).status).toBe(400);
    expect((await w.get('/views/tasks?status=bad')).status).toBe(400);
  });

  it('计划详情：不存在 404、非法编号 400', async () => {
    expect((await w.get(`/plans/${randomUUID()}`)).status).toBe(404);
    expect((await w.get('/plans/not-a-uuid')).status).toBe(400);
  });

  it('缺任一对象的查看权返回 403，不暴露计划是否存在', async () => {
    for (const denied of [EMPLOYMENT, PLAN]) {
      const client = tenantApi(w.db, { authorize: (request) => request.resource !== denied, clock: () => now });
      for (const path of ['/views', '/views/initiated', `/plans/${randomUUID()}`]) {
        expect((await w.get(path, client)).status, `${denied} ${path}`).toBe(403);
      }
    }
  });
});

describe('AC-ON-03、AC-ON-BE16-02 融入计划快照与五视图', () => {
  let w: World;
  let a1: { id: string; taskIds: string[] };
  let cycleA1: string;
  let cycleA2: string;
  let cycleB1: string;
  beforeAll(async () => {
    w = await world('ZZ_BE16_VIEWS');
    cycleA1 = await w.staff('ZZ_BE16_员工甲一', w.orgA);
    cycleA2 = await w.staff('ZZ_BE16_员工甲二', w.orgA);
    cycleB1 = await w.staff('ZZ_BE16_员工乙一', w.orgB);
    const started = await w.start(cycleA1, w.orgA);
    a1 = { id: started.id, taskIds: (await w.taskRows(started.id)).map(({ id }) => id) };
  });

  it('发起计划按方案冻结任务：今日已到开始日的任务进行中，其余待开启', async () => {
    const rows = await w.taskRows(a1.id);
    expect(rows).toHaveLength(3);
    const byDue = Object.fromEntries(rows.map((row) => [row.dueOn, row.status]));
    expect(byDue).toEqual({
      [integrationDate(entry, day(1))]: 'open',
      [integrationDate(entry, day(5))]: 'open',
      [integrationDate(entry, day(20))]: 'scheduled',
    });
    expect(rows.map(({ reminderDays }) => reminderDays)).toEqual([3, 3, 3]);
  });

  it('方案与任务池其后改动不影响已生成计划的快照', async () => {
    const before = await w.json(await w.get(`/plans/${a1.id}`));
    const patch = await w.api.request('PATCH', `${base}/schemes/${w.schemeA.id}`, {
      ...w.as,
      ifMatch: w.schemeA.revision,
      body: { name: { 'zh-CN': 'ZZ_BE16_方案甲改名' }, stages: [] },
    });
    expect(patch.status, await patch.clone().text()).toBe(200);
    const after = await w.json(await w.get(`/plans/${a1.id}`));
    expect(after.snapshot).toEqual(before.snapshot);
    expect(after.name).toEqual({ 'zh-CN': 'ZZ_BE16_方案甲' });
    expect(after.tasks).toHaveLength(3);
    expect(after.schemeId).toBe(w.schemeA.id);
  });

  it('五视图口径：已发起 / 即将到期 / 已逾期 / 任务 / 未发起，计数与列表同口径', async () => {
    const { counts } = await w.json<{ counts: Record<string, number> }>(await w.get('/views'));
    expect(counts).toEqual({ initiated: 1, 'due-soon': 1, overdue: 1, tasks: 3, 'not-started': 2 });
    const page = async (view: string, query = '') => w.json(await w.get(`/views/${view}${query}`));
    expect((await page('initiated')).items).toMatchObject([{ id: a1.id, cycleId: cycleA1, status: 'active' }]);
    const overdue = await page('overdue');
    expect(overdue.items).toMatchObject([{ dueOn: integrationDate(entry, day(1)), status: 'open' }]);
    const soon = await page('due-soon');
    expect(soon.items).toMatchObject([{ dueOn: integrationDate(entry, day(5)), status: 'open' }]);
    const notStarted = await page('not-started');
    expect(notStarted.items.map(({ cycleId }: { cycleId: string }) => cycleId).sort()).toEqual(
      [cycleA2, cycleB1].sort(),
    );
    expect(notStarted.total).toBe(counts['not-started']);
    for (const view of Object.keys(counts)) expect((await page(view)).total, view).toBe(counts[view]);
  });

  it('任务视图按阶段、状态、到期区间筛选，筛选在分页与总数之前生效', async () => {
    const stageKey = (await w.taskRows(a1.id))[0]!.stageKey;
    const filtered = async (query: string) => w.json(await w.get(`/views/tasks?${query}`));
    expect((await filtered(`stageKey=${stageKey}`)).total).toBe(3);
    expect((await filtered(`stageKey=${randomUUID()}`)).total).toBe(0);
    expect((await filtered('status=scheduled')).total).toBe(1);
    const window = await filtered(`dueFrom=${integrationDate(entry, day(2))}&dueTo=${integrationDate(entry, day(6))}`);
    expect(window.total).toBe(1);
    const paged = await filtered('status=open&page=1&pageSize=1');
    expect(paged).toMatchObject({ total: 2 });
    expect(paged.items).toHaveLength(1);
  });

  it('数据范围取两个对象的交集，范围为空时一律无结果（fail-closed），范围先于计数', async () => {
    const onlyA = restricted(w, { employment: [w.orgA], plan: [w.orgA] });
    const countsA = await w.json<{ counts: Record<string, number> }>(await w.get('/views', onlyA));
    expect(countsA.counts).toEqual({ initiated: 1, 'due-soon': 1, overdue: 1, tasks: 3, 'not-started': 1 });
    const intersect = restricted(w, { employment: [w.orgB], plan: [w.orgA] });
    const empty = await w.json<{ counts: Record<string, number> }>(await w.get('/views', intersect));
    expect(Object.values(empty.counts)).toEqual([0, 0, 0, 0, 0]);
    const none = restricted(w, { employment: [], plan: 'all' });
    expect((await w.json(await w.get('/views/initiated', none))).total).toBe(0);
    const nobody = restricted(w, { employment: 'all', plan: [] });
    expect((await w.json(await w.get('/views/not-started', nobody))).total).toBe(0);
  });

  it('范围外计划详情与不存在同为 404，跨租户同样 404', async () => {
    const onlyB = restricted(w, { employment: [w.orgB], plan: [w.orgB] });
    expect((await w.get(`/plans/${a1.id}`, onlyB)).status).toBe(404);
    const other = await world('ZZ_BE16_OTHER');
    const crossTenant = await other.get(`/plans/${a1.id}`);
    expect(crossTenant.status).toBe(404);
  });

  it('字段按融入对象的可见字段裁剪：列表、详情及其任务与历史', async () => {
    const trimmed = restricted(w, {
      employment: 'all',
      plan: 'all',
      fields: ['name', 'status', 'dueOn'],
    });
    const list = await w.json(await w.get('/views/tasks', trimmed));
    for (const item of list.items) expect(Object.keys(item).sort()).toEqual(['dueOn', 'name', 'status']);
    const detail = await w.json(await w.get(`/plans/${a1.id}`, trimmed));
    // 显式投影：业务字段按字段权裁剪，只保留形状键（次数、快照 / 任务 / 历史的嵌套），见 round2 / round3-fields。
    expect(Object.keys(detail).sort()).toEqual(['attempt', 'history', 'name', 'snapshot', 'status', 'tasks']);
    for (const item of detail.tasks) {
      expect(Object.keys(item)).toEqual(expect.arrayContaining(['dueOn', 'name', 'status']));
      expect(item).not.toHaveProperty('description');
    }
    const full = await w.json(await w.get(`/plans/${a1.id}`));
    expect(Object.keys(full)).toEqual(expect.arrayContaining(['snapshot', 'attempt', 'origin', 'tasks', 'history']));
  });
});

it.each([1, 3])('AC-ON-BE16-02 F-087〔21〕无设置权的临期列表与计数不随方案提醒 %i 天变化', async (days) => {
  const w = await world(`ZZ_BE16_DUE_${days}`);
  const profile = await installSpecialist(w);
  await limitPlanFields(w, profile, ['dueOn', 'status']);
  const get = await specialistClient(w, profile);
  const path = `/schemes/${w.schemeA.id}`;
  const patch = async (ifMatch: number, orgIds: string[]) =>
    w.json(
      await w.api.request('PATCH', base + path, {
        ...w.as,
        ifMatch,
        body: { reminder: { mode: 'on', days }, orgIds },
      }),
    );
  const start = async (name: string) => w.start((await w.hire(name, w.orgA, '2026-11-19')).cycleId, w.orgA);
  await patch(1, [w.orgA]);
  await start('ZZ_BE16_后天到期');
  const check = async (total: number) => {
    const page = async (n: number) => w.json(await get(`/views/due-soon?pageSize=1&page=${n}`));
    expect((await w.json(await get('/views'))).counts['due-soon']).toBe(total);
    expect(await page(1)).toMatchObject({ total, items: total ? [{ dueOn: '2026-11-23', status: 'open' }] : [] });
    expect(await page(2)).toEqual({ total, items: [] });
  };
  expect((await get(path)).status).toBe(403);
  await check(0);
  await bootstrapTenantAdmin(w.db, { tenantId: w.tenantId, userId: get.userId }, cmd());
  await check(days === 3 ? 1 : 0);
  if (days === 3) {
    await patch(2, [w.orgA, w.orgB]);
    await check(0);
    await start('ZZ_BE16_冻结越界');
    await patch(3, [w.orgA]);
    await check(1);
    expect((await w.api.request('DELETE', base + path, { ...w.as, ifMatch: 4 })).status).toBe(204);
    await check(1);
  }
});

describe('AC-ON-BE16-02 撤销、重新发起与同周期单计划', () => {
  let w: World;
  beforeAll(async () => {
    w = await world('ZZ_BE16_LIFECYCLE');
  });

  it('已完成的计划不能撤销，且审计只记一次完成', async () => {
    const cycle = await w.staff('ZZ_BE16_员工完成', w.orgB);
    const plan = await w.start(cycle, w.orgB);
    const [only] = await w.taskRows(plan.id);
    await w.run(async (tx) =>
      (await ports()).settleIntegrationTask(tx, w.ctx(only!.revision), only!.id, { score: 'ok' }),
    );
    const done = await w.json(await w.get(`/plans/${plan.id}`));
    expect(done).toMatchObject({ status: 'completed', revision: 2 });
    await expect(
      w.run(async (tx) => (await ports()).terminateIntegrationPlan(tx, w.ctx(2), plan.id)),
    ).rejects.toMatchObject({
      details: { reason: 'INTEGRATION_PLAN_COMPLETED' },
    });
    await expect(
      w.run(async (tx) => (await ports()).restartIntegrationPlan(tx, w.ctx(2), plan.id)),
    ).rejects.toMatchObject({
      details: { reason: 'INTEGRATION_PLAN_COMPLETED' },
    });
    const events = await w.run((tx) => tx.select().from(auditEvents).where(eq(auditEvents.objectId, plan.id)));
    expect(events.map(({ action }) => action).sort()).toEqual([
      'onboarding.integration_plan.settle',
      'onboarding.integration_plan.start',
    ]);
  });

  it.each([
    ['taskId', 'id'],
    ['taskStatus', 'status'],
    ['taskRevision', 'revision'],
  ] as const)('F-087〔21〕完成日志 %s 的列表、筛选和详情遵守 %s 字段权', async (field, code) => {
    const plan = await w.start(await w.staff(`ZZ_BE16_审计_${field}`, w.orgB), w.orgB);
    const [task] = await w.taskRows(plan.id);
    await w.run(async (tx) => (await ports()).settleIntegrationTask(tx, w.ctx(task!.revision), task!.id, {}));
    const all = ['id', 'status', 'revision'];
    const rights = { employment: [w.orgB], plan: [w.orgB], fields: all };
    const api = auditApi(w.db, () => now, { authorize: restrictedAuthorizer(rights) });
    const query = { objectId: plan.id, action: 'onboarding.integration_plan.settle' };
    const filtered = () => api.dataChanges(w.as, { ...query, field });
    const [hit] = (await filtered()).items;
    const value = { taskId: task!.id, taskStatus: 'completed', taskRevision: task!.revision + 1 }[field];
    expect(hit!.changes).toContainEqual(expect.objectContaining({ field, to: value }));
    const detail = () => api.dataChange(w.as, hit!.id);
    expect((await detail()).after).toHaveProperty(field, value);
    rights.fields = all.filter((key) => key !== code);
    expect(await filtered()).toMatchObject({ items: [], nextCursor: null });
    const [row] = (await api.dataChanges(w.as, query)).items;
    for (const shown of [row!, await detail()]) {
      expect(shown.changes.map((change) => change.field)).not.toContain(field);
      expect(shown).not.toHaveProperty(`before.${field}`);
      expect(shown).not.toHaveProperty(`after.${field}`);
      if (code === 'id') expect(shown.content).not.toContain(task!.id);
    }
  });

  it('撤销终止未完成任务并保留已完成任务；重新发起保留成果、其余按当日重开', async () => {
    const cycle = await w.staff('ZZ_BE16_员工重启', w.orgA);
    const plan = await w.start(cycle, w.orgA);
    const [first] = await w.taskRows(plan.id);
    const open = (await w.taskRows(plan.id)).filter(({ status }) => status === 'open');
    const target = open[0]!;
    await w.run(async (tx) =>
      (await ports()).settleIntegrationTask(tx, w.ctx(target.revision), target.id, { score: 'ok' }),
    );
    expect(first).toBeDefined();

    await expect(
      w.run(async (tx) => (await ports()).restartIntegrationPlan(tx, w.ctx(1), plan.id)),
    ).rejects.toMatchObject({
      details: { reason: 'INTEGRATION_PLAN_ACTIVE' },
    });
    await expect(
      w.run(async (tx) => (await ports()).terminateIntegrationPlan(tx, w.ctx(99), plan.id)),
    ).rejects.toMatchObject({
      code: 'REVISION_CONFLICT',
    });
    const ended = await w.run(async (tx) => (await ports()).terminateIntegrationPlan(tx, w.ctx(1), plan.id));
    expect(ended).toMatchObject({ status: 'terminated', revision: 2 });
    const terminated = await w.taskRows(plan.id);
    expect(terminated.filter(({ status }) => status === 'completed')).toHaveLength(1);
    expect(terminated.filter(({ status }) => status === 'terminated')).toHaveLength(2);

    const restarted = await w.run(async (tx) => (await ports()).restartIntegrationPlan(tx, w.ctx(2), plan.id));
    expect(restarted).toMatchObject({ attempt: 2, status: 'active', taskCount: 3 });
    const rows = await w.taskRows(restarted.id);
    const carried = rows.find(({ status }) => status === 'completed')!;
    expect(carried).toMatchObject({ taskKey: target.taskKey, carriedFromTaskId: target.id, result: { score: 'ok' } });
    expect(
      rows
        .filter(({ status }) => status !== 'completed')
        .map(({ status }) => status)
        .sort(),
    ).toEqual(['open', 'scheduled']);
    // 已发起视图每周期只取最新一次发起，详情历史列出各次发起。
    const detail = await w.json(await w.get(`/plans/${restarted.id}`));
    expect(detail.history.map(({ attempt }: { attempt: number }) => attempt)).toEqual([2, 1]);
    const initiated = await w.json(await w.get('/views/initiated'));
    expect(initiated.items.filter(({ cycleId }: { cycleId: string }) => cycleId === cycle)).toHaveLength(1);
    // 旧一次已不是最新，不能再次重新发起。
    await expect(
      w.run(async (tx) => (await ports()).restartIntegrationPlan(tx, w.ctx(2), plan.id)),
    ).rejects.toMatchObject({
      details: { reason: 'INTEGRATION_PLAN_NOT_LATEST' },
    });
  });

  it('同一周期同时只有一个进行中计划；自动发起同键幂等，终止后须重新发起而非再次发起', async () => {
    const cycle = await w.staff('ZZ_BE16_员工单计划', w.orgA);
    const key = `ZZ_BE16_${randomUUID()}`;
    const first = await w.start(cycle, w.orgA, { origin: 'auto', startKey: key });
    expect(first).toMatchObject({ attempt: 1, replayed: false });
    expect(await w.start(cycle, w.orgA, { origin: 'auto', startKey: key })).toMatchObject({
      id: first.id,
      replayed: true,
    });
    await expect(w.start(cycle, w.orgA)).rejects.toMatchObject({ details: { reason: 'INTEGRATION_PLAN_ACTIVE' } });
    await w.run(async (tx) => (await ports()).terminateIntegrationPlan(tx, w.ctx(1), first.id));
    await expect(w.start(cycle, w.orgA)).rejects.toMatchObject({ details: { reason: 'INTEGRATION_PLAN_EXISTS' } });
    const rows = await w.run((tx) => tx.select().from(onboardingIntegrationPlans));
    expect(rows.filter(({ staffId }) => staffId === cycle)).toHaveLength(1);
  });

  it('融入计划审计只对同时在两个对象数据范围内的人可见', async () => {
    const cycle = await w.staff('ZZ_BE16_员工审计', w.orgA);
    const plan = await w.start(cycle, w.orgA);
    const query = { objectId: plan.id };
    const visible = async (authorize?: () => boolean) =>
      (await auditApi(w.db, () => now, authorize ? { authorize } : {}).dataChanges(w.as, query)).items;
    expect((await visible()).map(({ action }: { action: string }) => action)).toEqual([
      'onboarding.integration_plan.start',
    ]);
    const orgA = [w.orgA];
    expect(await visible(restrictedAuthorizer({ employment: orgA, plan: orgA }))).toHaveLength(1);
    expect(await visible(restrictedAuthorizer({ employment: [w.orgB], plan: orgA }))).toEqual([]);
    expect(await visible(restrictedAuthorizer({ employment: orgA, plan: [] }))).toEqual([]);
  });

  it('没有匹配方案的周期不发起，不兜底', async () => {
    const cycle = await w.staff('ZZ_BE16_员工无方案', w.orgA);
    await expect(w.start(cycle, randomUUID())).rejects.toMatchObject({
      details: { reason: 'INTEGRATION_SCHEME_NOT_MATCHED' },
    });
  });

  it.skipIf(testDbMode() !== 'pg')('PG16 并发：手动与自动发起、重复撤销、重复重新发起各只成功一次', async () => {
    const cycle = await w.staff('ZZ_BE16_员工并发', w.orgA);
    const [manual, auto] = await Promise.allSettled([
      w.start(cycle, w.orgA),
      w.start(cycle, w.orgA, { origin: 'auto', startKey: `ZZ_BE16_${randomUUID()}` }),
    ]);
    expect([manual.status, auto.status].sort()).toEqual(['fulfilled', 'rejected']);
    const winner = (manual.status === 'fulfilled' ? manual : (auto as PromiseFulfilledResult<never>)).value as {
      id: string;
    };

    const ended = await Promise.allSettled([
      w.run(async (tx) => (await ports()).terminateIntegrationPlan(tx, w.ctx(1), winner.id)),
      w.run(async (tx) => (await ports()).terminateIntegrationPlan(tx, w.ctx(1), winner.id)),
    ]);
    expect(ended.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    const restarts = await Promise.allSettled([
      w.run(async (tx) => (await ports()).restartIntegrationPlan(tx, w.ctx(2), winner.id)),
      w.run(async (tx) => (await ports()).restartIntegrationPlan(tx, w.ctx(2), winner.id)),
    ]);
    expect(restarts.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    const rows = await w.run((tx) => tx.select().from(onboardingIntegrationPlans));
    const mine = rows.filter(({ staffId }) => staffId === cycle);
    expect(mine.map(({ attempt, status }) => `${attempt}:${status}`).sort()).toEqual(['1:terminated', '2:active']);
  });
});
