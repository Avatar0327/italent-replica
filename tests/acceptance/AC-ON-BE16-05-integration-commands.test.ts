import './support/exit-gate-enforced.js';
import { sql } from '@italent/db';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import { commandResultPath, parseCommandResult } from '../../apps/web/src/foundation/forms/command-result.js';
import { installExitSeeds } from './AC-EXIT-support.js';
import { tenantApi } from './support/tenant-api.js';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { base, restricted, world } from './support/integration-plans-world.js';

const database = useTestDb();

async function expectCommandReceipt(
  response: Response,
  commandId: string,
  expected: {
    commandType: string;
    businessId: string | null;
    revision: number | null;
    httpStatus: 200 | 201;
    items?: unknown[];
  },
) {
  expect(response.status, commandId).toBe(200);
  const body = await response.json();
  expect.soft(() => parseCommandResult(body, commandId), commandId).not.toThrow();
  expect.soft(body, commandId).toEqual({
    ...expected,
    commandId,
    status: 'succeeded',
    businessType: null,
    completedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.+Z$/),
  });
}

it('F-586 视图动作与写入口同权限，离职撤销计划和未完成任务', async () => {
  const fixture = await world(database, 'be16-3b-exit');
  const person = await fixture.hire('融入离职员工', fixture.orgB);
  const plan = await fixture.start(person.cycleId, fixture.orgB);
  const detail = () => fixture.get(`/plans/${plan.id}`).then(fixture.json);
  expect((await detail()).availableActions, '进行中计划应声明可撤销动作').toEqual(
    expect.arrayContaining(['terminate']),
  );

  const denied = restricted(fixture, { employment: [fixture.orgB], plan: [] });
  const outOfScope = await denied.request('POST', `${base}/plans/${plan.id}/terminate`, {
    ...fixture.as,
    ifMatch: plan.revision,
    body: {},
  });
  expect(outOfScope.status).toBe(404);
  await installExitSeeds(fixture.db, fixture.tenantId);
  const leave = await fixture.business(person.employeeId, {
    kind: 'leave',
    mode: 'direct',
    lastWorkDate: '2026-11-21',
    fields: {},
  });
  expect(leave.status).toBe('approved');
  const errors: unknown[] = [];
  const clock = () => new Date('2026-11-22T08:00:00Z');
  await startEmploymentActivationScheduler(fixture.db, { clock, onError: (error) => errors.push(error) }).stop();
  expect(errors).toEqual([]);
  expect(await fixture.taskRows(plan.id)).toEqual([expect.objectContaining({ status: 'terminated' })]);
  const later = tenantApi(fixture.db, { clock });
  expect((await fixture.json(await fixture.get(`/plans/${plan.id}`, later))).availableActions).toEqual([]);
  const restart = await later.request('POST', `${base}/plans/${plan.id}/restart`, {
    ...fixture.as,
    ifMatch: plan.revision + 1,
    body: {},
  });
  expect(restart.status).toBe(409);
});

it('AC-ON-BE16-05 批量逐对象验版及裁剪，重放与回查复核当前范围', async () => {
  const w = await world(database, 'be16-3b-batch');
  const a = await w.hire('可发起员工', w.orgA);
  const b = await w.hire('范围外员工', w.orgB);
  const stale = await w.hire('已改版员工', w.orgA);
  const rights: { employment: string[]; plan: string[] } = { employment: [w.orgA], plan: [w.orgA] };
  const api = restricted(w, rights);
  const page = await w.json(await w.get('/views/not-started', api));
  expect(page.items.map(({ cycleId }: { cycleId: string }) => cycleId).sort()).toEqual(
    [a.cycleId, stale.cycleId].sort(),
  );
  const row = page.items.find(({ cycleId }: { cycleId: string }) => cycleId === a.cycleId);
  expect(row.availableActions).toEqual(['start', 'startBatch']);
  const key = 'be16-batch-start';
  const otherRevision = (await w.s.getEmployee(b.employeeId)).revision;
  const submit = (idempotencyKey = key) =>
    api.request('POST', `${base}/plans/start-batch`, {
      ...w.as,
      ifMatch: 0,
      idempotencyKey,
      body: {
        targets: [
          { id: a.cycleId, revision: row.revision },
          { id: b.cycleId, revision: otherRevision },
          { id: stale.cycleId, revision: 1 },
        ],
      },
    });
  const direct = [
    { id: a.cycleId, revision: 1, status: 'active' },
    { id: stale.cycleId, status: 'failed', code: 'REVISION_CONFLICT' },
  ];
  expect(await w.json(await submit())).toEqual({ items: direct });
  expect(await w.json(await submit())).toMatchObject({ items: [{ id: a.cycleId }, { id: stale.cycleId }] });
  const lookup = () => api.request('GET', commandResultPath(key), w.as);
  await expectCommandReceipt(await lookup(), key, {
    commandType: `POST ${base}/plans/start-batch`,
    businessId: null,
    revision: null,
    httpStatus: 200,
    items: direct, // F-734：批量回查带与直接响应一致的逐条结果
  });
  rights.plan = [];
  expect(await w.json(await submit())).toEqual({ items: [] });
  expect((await lookup()).status).toBe(404);
  const rows = await w.run(async (tx) =>
    rowsOf(
      await tx.execute(sql`
    SELECT staff_id FROM onboarding_integration_plans WHERE tenant_id=${w.tenantId}`),
    ),
  );
  expect(rows).toEqual([{ staff_id: a.cycleId }]);
});

it('AC-ON-BE16-05 催办、同步和重发检查当前版本，撤按钮后无动作及写入', async () => {
  const w = await world(database, 'be16-3b-actions');
  const employee = await w.hire('手动融入员工', w.orgB);
  const plan = await w.start(employee.cycleId, w.orgB);
  const [task] = await w.taskRows(plan.id);
  const denied = tenantApi(w.db, {
    clock: () => w.ctx().now,
    authorize: (request) => request.action !== 'object.button' || !request.resource?.includes('BE16.IntegrationRemind'),
  });
  const call = (path: string, ifMatch: number, body: unknown = {}, idempotencyKey?: string, api = w.api) =>
    api.request('POST', `${base}${path}`, { ...w.as, ifMatch, body, ...(idempotencyKey ? { idempotencyKey } : {}) });
  const actionRow = async (api = w.api) => (await w.json(await w.get('/views/tasks', api))).items[0];
  const remind = `/tasks/${task!.id}/remind`;
  const key = 'be16-manual-remind';
  expect((await actionRow()).availableActions).toEqual(['remind']);
  expect((await actionRow(denied)).availableActions).toEqual([]);
  expect((await call(remind, task!.revision, {}, key, denied)).status).toBe(403);
  expect(await w.json(await call(remind, task!.revision, {}, key))).toMatchObject({ id: task!.id, status: 'open' });
  expect((await call(remind, task!.revision, {}, key)).status).toBe(200);
  const notices = () =>
    w.run(async (tx) =>
      rowsOf(
        await tx.execute(sql`SELECT id FROM approval_notifications
    WHERE tenant_id=${w.tenantId} AND business_type='onboarding_integration_task' AND business_id=${task!.id}`),
      ),
    );
  expect(await notices()).toHaveLength(1);

  const source = await w.api.request('GET', `${base}/task-pool/${task!.poolTaskId}`, w.as);
  const { revision } = await w.json(source);
  const poolChanged = await w.api.request('PATCH', `${base}/task-pool/${task!.poolTaskId}`, {
    ...w.as,
    ifMatch: revision,
    body: { name: '同步后名称', description: '同步后说明' },
  });
  expect(poolChanged.status).toBe(200);
  const sync = `/plans/${plan.id}/sync-task-text`;
  expect((await call(sync, plan.revision, { targets: [{ id: task!.id, revision: task!.revision + 1 }] })).status).toBe(
    409,
  );
  expect(
    await w.json(await call(sync, plan.revision, { targets: [{ id: task!.id, revision: task!.revision }] })),
  ).toMatchObject({ revision: plan.revision + 1 });
  expect((await w.taskRows(plan.id))[0]).toMatchObject({
    name: '同步后名称',
    description: '同步后说明',
    action: task!.action,
    revision: task!.revision + 1,
  });
  expect(await w.json(await call(`/plans/${plan.id}/terminate`, plan.revision + 1))).toMatchObject({
    status: 'terminated',
  });
  const recipient = await w.run(async (tx) =>
    rowsOf<{ user_id: string }>(
      await tx.execute(sql`
    SELECT user_id FROM onboarding_integration_assignees WHERE tenant_id=${w.tenantId} AND task_id=${task!.id}`),
    ),
  );
  const inbox = await w.api.request('GET', '/api/tenant/approval/notifications', {
    tenant: w.tenantId,
    user: recipient[0]!.user_id,
  });
  expect((await w.json(inbox)).items).not.toContainEqual(expect.objectContaining({ businessId: task!.id }));
  expect((await call(remind, task!.revision + 2)).status).toBe(409);
  const restarted = await w.json(await call(`/plans/${plan.id}/restart`, plan.revision + 2));
  expect(restarted).toMatchObject({ revision: 1, status: 'active' });
  expect(await w.taskRows(restarted.id)).toEqual([
    expect.objectContaining({
      taskKey: task!.taskKey,
      action: task!.action,
      status: 'open',
    }),
  ]);
});

it('AC-ON-BE16-05 F-120 单项 HR 命令的真实回查可由前端解析，撤范围统一返回 404', async () => {
  const w = await world(database, 'be16-3b-f120');
  const person = await w.hire('融入命令回查员工', w.orgB);
  const rights = { employment: [w.orgB], plan: [w.orgB] };
  const api = restricted(w, rights);
  const keys: string[] = [];
  type Receipt = { id: string; revision: number };
  const command = async (path: string, revision: number, body: unknown = {}, httpStatus: 200 | 201 = 200) => {
    const key = `integration-f120-${keys.length}`;
    keys.push(key);
    const response = await api.request('POST', `${base}${path}`, {
      ...w.as,
      ifMatch: revision,
      body,
      idempotencyKey: key,
    });
    expect(response.status, await response.clone().text()).toBe(httpStatus);
    const receipt = (await response.json()) as Receipt;
    await expectCommandReceipt(await api.request('GET', commandResultPath(key), w.as), key, {
      commandType: `POST ${base}${path.replace(/\/[0-9a-f-]{36}(?=\/|$)/i, '/:id')}`,
      businessId: receipt.id,
      revision: receipt.revision,
      httpStatus,
    });
    return receipt;
  };
  const plan = await command('/plans', 0, { staffId: person.cycleId }, 201);
  const [task] = await w.taskRows(plan.id);
  await command(`/tasks/${task!.id}/remind`, task!.revision);
  const synced = await command(`/plans/${plan.id}/sync-task-text`, plan.revision, {
    targets: [{ id: task!.id, revision: task!.revision }],
  });
  const ended = await command(`/plans/${plan.id}/terminate`, synced.revision);
  await command(`/plans/${plan.id}/restart`, ended.revision);
  rights.plan = [];
  for (const key of keys) expect((await api.request('GET', commandResultPath(key), w.as)).status).toBe(404);
});
