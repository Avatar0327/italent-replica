import { randomUUID } from 'node:crypto';
import { grantMembership, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { assignUserAppScope } from '../../apps/api/src/modules/permission/data-scope-admin.js';
import {
  grantStandardProfile,
  installStandardProfiles,
} from '../../apps/api/src/modules/permission/standard-profiles.js';
import { clientAt, now, restricted, world as buildWorld, type World } from './support/integration-plans-world.js';
import { newUser } from './support/platform-api.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const world = (label: string) => buildWorld(database, label);

/** 租户内装标准身份，给新成员授“人事专员”并按部门范围授数据范围；用生产授权器，不走默认放行。 */
async function standardSpecialist(w: World, profiles: { id: string; code: string; licenseType: string | null }[]) {
  const hr = await newUser(w.db, `ZZ_BE16_R2_HR_${uniqueSuffix()}`);
  await grantMembership(w.db, { tenantId: w.tenantId, userId: hr.id, expectedRevision: 0 }, cmd());
  await withTenant(w.db, w.tenantId, async (tx) => {
    const write = { tenantId: w.tenantId, userId: w.s.user.id, now, commandId: randomUUID() };
    await grantStandardProfile(
      tx,
      { tenantId: w.tenantId, actorUserId: null, now, commandId: randomUUID() },
      { userId: hr.id, profile: profiles.find(({ code }) => code === 'standard_hr_specialist')! },
    );
    await assignUserAppScope(tx, write, hr.id, 'TenantBase', 0, {
      kind: 'org_range',
      orgRanges: [{ orgId: w.orgA, dimension: 'admin', includeDescendants: true }],
    });
  });
  const api = tenantApi(w.db, { authorize: undefined, clock: () => now });
  return (path: string) =>
    api.request('GET', `/api/tenant/onboarding/integration${path}`, { user: hr.id, tenant: w.tenantId });
}

const TASK_STRUCTURE = ['carriedFromTaskId', 'category', 'reminderDays', 'stageKey', 'stageName'];

describe('AC-ON-BE16-02 第 2 轮 P2-3 计划详情的快照、任务、历史投影', () => {
  let w: World;
  let planId: string;
  let standardGet: Awaited<ReturnType<typeof standardSpecialist>>;
  beforeAll(async () => {
    w = await world('ZZ_BE16_R2_PROJECTION');
    const profiles = await withTenant(w.db, w.tenantId, (tx) =>
      installStandardProfiles(tx, { tenantId: w.tenantId, actorUserId: null, now, commandId: randomUUID() }),
    );
    standardGet = await standardSpecialist(w, profiles);
    planId = (await w.start(await w.staff(`ZZ_BE16_投影_${uniqueSuffix()}`, w.orgA), w.orgA)).id;
  });

  it('真实标准人事专员：详情带冻结快照与历史次数、时间，且不泄露方案管理字段', async () => {
    const response = await standardGet(`/plans/${planId}`);
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await w.json(response);
    expect(body.snapshot.name).toEqual({ 'zh-CN': 'ZZ_BE16_方案甲' });
    expect(body.snapshot.stages[0].tasks).toHaveLength(3);
    expect(body.snapshot.stages[0].tasks[0]).toMatchObject({ assignee: { type: 'employee' } });
    // 方案范围与优先级等管理字段不属于计划详情，不随快照整体放行。
    for (const key of ['conditions', 'orgIds', 'priority', 'failureRecipientId'])
      expect(body.snapshot, key).not.toHaveProperty(key);
    expect(body.history[0]).toMatchObject({ attempt: 1, status: 'active' });
    expect(typeof body.history[0].startedAt).toBe('string');
    expect(body.tasks).toHaveLength(3);
    expect(body.tasks[0]).toMatchObject({ stageName: 'ZZ_BE16_第一阶段', category: 'probation_assessment' });
  });

  it('受限角色只看名称与状态：业务字段按字段权裁剪，固定结构键保留，快照与任务同口径', async () => {
    const api = restricted(w, { employment: [w.orgA], plan: [w.orgA], fields: ['name', 'status'] });
    const body = await w.json(await w.get(`/plans/${planId}`, api));
    expect(Object.keys(body).sort()).toEqual(['attempt', 'history', 'name', 'origin', 'snapshot', 'status', 'tasks']);
    expect(Object.keys(body.snapshot).sort()).toEqual(['name', 'reminder', 'stages']);
    expect(Object.keys(body.snapshot.stages[0]).sort()).toEqual(['id', 'name', 'tasks']);
    expect(Object.keys(body.snapshot.stages[0].tasks[0]).sort()).toEqual([
      'employeeVisible',
      'id',
      'poolTaskId',
      'reminder',
    ]);
    expect(Object.keys(body.tasks[0]).sort()).toEqual([...TASK_STRUCTURE, 'name', 'status'].sort());
    expect(Object.keys(body.history[0]).sort()).toEqual(['attempt', 'endedAt', 'origin', 'startedAt', 'status']);
  });
});

describe('AC-ON-BE16-02 第 2 轮 P2-4 筛选与统计按字段权在查询前约束', () => {
  let w: World;
  const noDueOn = ['id', 'revision', 'name', 'status', 'cycleId', 'schemeId', 'startOn', 'completedAt'];
  beforeAll(async () => {
    w = await world('ZZ_BE16_R2_FILTERS');
    await w.start(await w.staff(`ZZ_BE16_筛选_${uniqueSuffix()}`, w.orgA), w.orgA);
  });
  const client = (fields: string[]) => restricted(w, { employment: [w.orgA], plan: [w.orgA], fields });
  const forbidden = async (path: string, fields: string[]) => {
    const response = await w.get(path, client(fields));
    return {
      status: response.status,
      code: ((await response.json()) as { error?: { code: string } }).error?.code ?? 'OK',
    };
  };

  it('无截止日字段权：按截止日上下界筛选一律 403，匹配与否都不返回条数', async () => {
    const hit = '/views/tasks?dueFrom=2026-11-18&dueTo=2026-11-18';
    const miss = '/views/tasks?dueFrom=2030-01-01&dueTo=2030-01-01';
    expect(await forbidden(hit, noDueOn)).toEqual({ status: 403, code: 'FIELD_FORBIDDEN' });
    expect(await forbidden(miss, noDueOn)).toEqual({ status: 403, code: 'FIELD_FORBIDDEN' });
  });

  it('无截止日字段权：依赖截止日判断的两个视图 403，页签计数不含它们', async () => {
    expect(await forbidden('/views/overdue', noDueOn)).toEqual({ status: 403, code: 'FIELD_FORBIDDEN' });
    expect(await forbidden('/views/due-soon', noDueOn)).toEqual({ status: 403, code: 'FIELD_FORBIDDEN' });
    const { counts } = await w.json<{ counts: Record<string, number> }>(await w.get('/views', client(noDueOn)));
    expect(Object.keys(counts).sort()).toEqual(['initiated', 'not-started', 'tasks']);
  });

  it('无状态字段权：按状态筛选 403；全部任务不带筛选仍可读且不含截止日', async () => {
    const withoutStatus = noDueOn.filter((code) => code !== 'status');
    expect(await forbidden('/views/tasks?status=open', withoutStatus)).toEqual({
      status: 403,
      code: 'FIELD_FORBIDDEN',
    });
    const list = await w.json<{ items: Record<string, unknown>[]; total: number }>(
      await w.get('/views/tasks', client(noDueOn)),
    );
    expect(list.total).toBeGreaterThan(0);
    expect(list.items.every((item) => !('dueOn' in item))).toBe(true);
  });

  it('字段权齐全时筛选与计数照常（含阶段筛选不需字段权）', async () => {
    const all = restricted(w, { employment: [w.orgA], plan: [w.orgA] });
    const ranged = await w.json<{ total: number }>(
      await w.get('/views/tasks?dueFrom=2026-11-18&dueTo=2026-11-18', all),
    );
    expect(ranged.total).toBeGreaterThan(0);
    const { counts } = await w.json<{ counts: Record<string, number> }>(await w.get('/views', all));
    expect(Object.keys(counts).sort()).toEqual(['due-soon', 'initiated', 'not-started', 'overdue', 'tasks']);
    expect(clientAt(w, '2026-11-21')).toBeDefined();
  });
});
