import { grantMembership } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import type * as Batch from '../../apps/api/src/modules/onboarding/integration-commands-batch.js';
import { commandResultPath } from '../../apps/web/src/foundation/forms/command-result.js';
import { base, day, now, restricted, world, type World } from './support/integration-plans-world.js';
import { cmd, seedTenantWithMember, tenantApi } from './support/tenant-api.js';

/** 放在两次过滤之间执行的钩子：模拟授权之后、投影之前数据范围收窄（跨业务日或并发撤权）。 */
const between = vi.hoisted(() => ({ run: undefined as undefined | (() => void) }));
vi.mock('../../apps/api/src/modules/onboarding/integration-commands-batch.js', async (importOriginal) => {
  const original = await importOriginal<typeof Batch>();
  return {
    ...original,
    filterIntegrationBatch: async (...args: Parameters<typeof original.filterIntegrationBatch>) => {
      const visible = await original.filterIntegrationBatch(...args);
      const hook = between.run;
      between.run = undefined;
      hook?.();
      return visible;
    },
  };
});

/** F-734：start-batch 的命令结果回查在八键摘要之外带逐条结果（docs/08_设计/F-120 返回结构）。 */
const database = useTestDb();
const batchType = `POST ${base}/plans/start-batch`;
const EIGHT = [
  'commandId',
  'status',
  'commandType',
  'businessType',
  'businessId',
  'revision',
  'httpStatus',
  'completedAt',
];
type Item = { id: string; status: string; revision?: number; code?: string };

/** 只含导师型任务的方案：开始时不生成任务，返回 INTEGRATION_MENTOR_UNAVAILABLE（DEC-1048）。 */
async function mentorOrg(w: World) {
  const send = async (path: string, body: unknown) => {
    const response = await w.api.request('POST', `${base}${path}`, { ...w.as, ifMatch: 0, body });
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as { id: string };
  };
  const poolTask = await send('/task-pool', {
    code: 'ZZ_F734_FORM',
    name: 'ZZ_F734_FORM',
    category: 'administrative',
    action: { type: 'form', fields: [{ code: 'ack', label: '确认', kind: 'boolean', required: true }] },
  });
  const org = await w.s.org('ZZ_F734_导师部门', { establishedOn: '2026-01-01' });
  const task = {
    poolTaskId: poolTask.id,
    start: day(1),
    due: day(21),
    assignee: { type: 'role', role: 'mentor' },
    employeeVisible: true,
    reminder: { mode: 'inherit' },
  };
  await send('/schemes', {
    name: { 'zh-CN': 'ZZ_F734_导师方案' },
    orgIds: [org.id],
    failureRecipientId: w.as.user,
    stages: [{ name: 'ZZ_F734_阶段', start: day(1), due: day(21), tasks: [task] }],
  });
  return org.id;
}

async function setup(label: string) {
  const w = await world(database, label);
  const ok = await w.hire('F734可发起', w.orgA);
  const second = await w.hire('F734第二位', w.orgB);
  const stale = await w.hire('F734已改版', w.orgA);
  const mentor = await w.hire('F734导师型', await mentorOrg(w));
  const page = await w.json<{ items: { cycleId: string; revision: number }[] }>(await w.get('/views/not-started'));
  const target = (cycleId: string) => ({
    id: cycleId,
    revision: page.items.find((row) => row.cycleId === cycleId)!.revision,
  });
  return { w, ok, second, stale, mentor, target };
}

const submitter = (
  w: World,
  api: ReturnType<typeof restricted>,
  targets: { id: string; revision: number }[],
  key: string,
) => api.request('POST', `${base}/plans/start-batch`, { ...w.as, ifMatch: 0, idempotencyKey: key, body: { targets } });

it('F-734 回查带逐条结果：与直接响应逐条一致，含失败行与导师不可用，原样带出', async () => {
  const { w, ok, stale, mentor, target } = await setup('f734-items');
  const api = restricted(w, { employment: 'all', plan: 'all' });
  const response = await submitter(
    w,
    api,
    [target(ok.cycleId), { id: stale.cycleId, revision: 99 }, target(mentor.cycleId)],
    'f734-k1',
  );
  const direct = (await w.json<{ items: Item[] }>(response)).items;
  expect(direct.map(({ code }) => code)).toEqual([undefined, 'REVISION_CONFLICT', 'INTEGRATION_MENTOR_UNAVAILABLE']);
  const result = await w.json(await api.request('GET', commandResultPath('f734-k1'), w.as));
  expect(result).toMatchObject({ commandType: batchType, status: 'succeeded', businessId: null, revision: null });
  expect(result.items).toEqual(direct);
  expect(Object.keys(result).sort()).toEqual([...EIGHT, 'items'].sort());
});

it('F-734 部分目标此后不可见时从 items 去掉且不占位；全部不可见回查 404', async () => {
  const { w, ok, second, target } = await setup('f734-scope');
  const rights = { employment: [w.orgA, w.orgB], plan: [w.orgA, w.orgB] };
  const api = restricted(w, rights);
  await w.json(await submitter(w, api, [target(ok.cycleId), target(second.cycleId)], 'f734-k2'));
  const lookup = () => api.request('GET', commandResultPath('f734-k2'), w.as);
  expect((await w.json<{ items: Item[] }>(await lookup())).items.map(({ id }) => id)).toEqual([
    ok.cycleId,
    second.cycleId,
  ]);
  rights.plan = [w.orgA];
  rights.employment = [w.orgA];
  expect((await w.json<{ items: Item[] }>(await lookup())).items.map(({ id }) => id)).toEqual([ok.cycleId]);
  rights.plan = [];
  expect((await lookup()).status).toBe(404);
});

it('F-734 单个发起与别人的批量命令：单个仍是八键摘要，别人回查 404', async () => {
  const { w, ok, second, target } = await setup('f734-other');
  const api = restricted(w, { employment: 'all', plan: 'all' });
  const single = await api.request('POST', `${base}/plans`, {
    ...w.as,
    ifMatch: 0,
    idempotencyKey: 'f734-single',
    body: { staffId: ok.cycleId },
  });
  expect(single.status).toBe(201);
  const singleResult = await w.json(await api.request('GET', commandResultPath('f734-single'), w.as));
  expect(Object.keys(singleResult).sort()).toEqual([...EIGHT].sort());
  await w.json(await submitter(w, api, [target(second.cycleId)], 'f734-k3'));
  const outsider = await seedTenantWithMember(w.db, 'f734-outsider');
  await grantMembership(w.db, { tenantId: w.tenantId, userId: outsider.user.id, expectedRevision: 0 }, cmd());
  const other = await api.request('GET', commandResultPath('f734-k3'), { tenant: w.tenantId, user: outsider.user.id });
  expect(other.status).toBe(404);
});

it('F-734 r1 授权通过后、投影时目标全部不可见：回查 404，不返回空的逐条结果', async () => {
  const { w, second, target } = await setup('f734-race');
  const rights = { employment: [w.orgB], plan: [w.orgB] };
  const api = restricted(w, rights);
  await w.json(await submitter(w, api, [target(second.cycleId)], 'f734-k4'));
  between.run = () => {
    rights.plan = [];
  };
  const response = await api.request('GET', commandResultPath('f734-k4'), w.as);
  expect(response.status, await response.clone().text()).toBe(404);
});

it('F-734 r1 撤掉 startBatch 按钮权限、保留成员与范围：回查是 404 NOT_FOUND，不是 403', async () => {
  const { w, second, target } = await setup('f734-button');
  await w.json(
    await submitter(w, restricted(w, { employment: 'all', plan: 'all' }), [target(second.cycleId)], 'f734-k5'),
  );
  const revoked = tenantApi(w.db, {
    clock: () => now,
    authorize: (request) =>
      request.action !== 'object.button' || !request.resource?.includes('BE16.IntegrationStartBatch'),
  });
  const response = await revoked.request('GET', commandResultPath('f734-k5'), w.as);
  expect(response.status, await response.clone().text()).toBe(404);
  expect(await response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
});
