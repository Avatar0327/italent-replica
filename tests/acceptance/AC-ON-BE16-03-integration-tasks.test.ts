import { bootstrapTenantAdmin } from '@italent/api';
import {
  and,
  auditEvents,
  eq,
  grantMembership,
  onboardingIntegrationAssignees,
  onboardingIntegrationTasks,
  revokeMembership,
  sql,
  type Db,
} from '@italent/db';
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import * as audit from '../../apps/api/src/audit/record.js';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import { completeIntegrationForm } from '../../apps/api/src/modules/onboarding/integration-task-complete.js';
import { auditApi } from './AC-AUD-support.js';
import { addMember, createProfile, grant, makeGrantable } from './AC-PRM-support.js';
import {
  base,
  day,
  entry,
  now,
  PLAN_FIELDS,
  restricted,
  restrictedAuthorizer,
  world,
  type World,
} from './support/integration-plans-world.js';
import { allowAll, cmd, seedTenantWithMember, tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const mine = '/api/tenant/onboarding/my/integration';

async function configure(
  fixture: World,
  assignees: { rule: Record<string, unknown>; visible: boolean; start?: number }[],
  managerId?: string,
) {
  const pool = await fixture.api.request('POST', `${base}/task-pool`, {
    ...fixture.as,
    ifMatch: 0,
    body: {
      code: 'ZZ_BE16_FORM',
      name: 'ZZ_BE16_FORM',
      category: 'administrative',
      action: {
        type: 'form',
        fields: [
          { code: 'ack', label: '确认', kind: 'boolean', required: true },
          { code: 'id', label: '表单编号', kind: 'text', required: false },
          { code: 'taskStatus', label: '表单备注', kind: 'text', required: false },
        ],
      },
    },
  });
  expect(pool.status, await pool.clone().text()).toBe(201);
  const { id: poolTaskId } = (await pool.json()) as { id: string };
  const org = await fixture.s.org('ZZ_BE16_办理部门', {
    establishedOn: entry,
    ...(managerId
      ? { personInChargeId: managerId, hrbpId: managerId, parents: { admin: { parentId: fixture.orgA } } }
      : {}),
  });
  const scheme = await fixture.api.request('POST', `${base}/schemes`, {
    ...fixture.as,
    ifMatch: 0,
    body: {
      name: { 'zh-CN': 'ZZ_BE16_办理方案' },
      orgIds: [org.id],
      failureRecipientId: fixture.as.user,
      stages: [
        {
          name: 'ZZ_BE16_阶段',
          start: day(1),
          due: day(21),
          tasks: assignees.map(({ rule, visible, start = 1 }) => ({
            poolTaskId,
            start: start === 8 ? { unit: 'week', ordinal: 2 } : day(start),
            due: day(rule.type === 'identity' ? 1 : 21),
            assignee: rule,
            employeeVisible: visible,
            reminder: { mode: 'inherit' },
          })),
        },
      ],
    },
  });
  expect(scheme.status, await scheme.clone().text()).toBe(201);
  const employee = await fixture.hire('ZZ_BE16_办理员工', org.id, undefined, {
    fields: { employType: 'internal', departmentId: org.id, ...(managerId ? { directManagerId: managerId } : {}) },
  });
  return {
    orgId: org.id,
    employeeId: employee.employeeId,
    staffId: employee.cycleId,
    self: { tenant: fixture.tenantId, user: await account(fixture, employee.employeeId) },
  };
}

async function account(fixture: World, employeeId: string) {
  const [link] = rowsOf<{ user_id: string }>(
    await fixture.run((tx) =>
      tx.execute(sql`
    SELECT user_id FROM permission_user_person_links
    WHERE tenant_id = ${fixture.tenantId} AND employee_id = ${employeeId}
  `),
    ),
  );
  return link!.user_id;
}

it('本人 HTTP 只见本人可见任务，受托人只见所托任务并可经 HTTP 办理', async () => {
  const fixture = await world(database, 'be16-3a-reads');
  const outsider = await seedTenantWithMember(fixture.db, 'be16-3a-outsider');
  await grantMembership(
    fixture.db,
    { tenantId: fixture.tenantId, userId: outsider.user.id, expectedRevision: 0 },
    cmd(),
  );
  const target = await configure(fixture, [
    { rule: { type: 'member', id: fixture.as.user }, visible: false },
    { rule: { type: 'employee' }, visible: true, start: 8 },
  ]);
  const plan = await fixture.start(target.staffId, target.orgId);
  const tasks = await fixture.taskRows(plan.id);
  const delegated = tasks.find(({ employeeVisible }) => !employeeVisible)!;
  const future = tasks.find(({ employeeVisible }) => employeeVisible)!;
  const list = await fixture.json(await fixture.api.request('GET', `${mine}/plans`, target.self));
  expect(list.items).toEqual([expect.objectContaining({ id: plan.id })]);
  const detail = await fixture.json(await fixture.api.request('GET', `${mine}/plans/${plan.id}`, target.self));
  expect(detail.tasks).toEqual([expect.objectContaining({ id: future.id, status: 'scheduled' })]);
  const path = `${mine}/tasks/${delegated.id}`;
  expect((await fixture.api.request('GET', path, target.self)).status).toBe(404);
  expect((await fixture.api.request('GET', path, { tenant: fixture.tenantId, user: outsider.user.id })).status).toBe(
    404,
  );
  expect((await fixture.api.request('GET', path, { tenant: outsider.tenant.id, user: outsider.user.id })).status).toBe(
    404,
  );
  const task = await fixture.json(await fixture.api.request('GET', path, fixture.as));
  expect(task).toMatchObject({ id: delegated.id, status: 'open' });
  expect(task).not.toHaveProperty('assignees');
  const limited = restricted(fixture, { employment: [], plan: [], fields: ['id', 'status'] });
  expect(await fixture.json(await limited.request('GET', path, fixture.as))).toEqual({
    id: delegated.id,
    status: 'open',
  });
  const write = (actor: { tenant: string; user: string }) =>
    completeIntegrationForm(
      { db: fixture.db, authorize: allowAll, clock: () => now },
      { ...fixture.ctx(delegated.revision), tenantId: actor.tenant, userId: actor.user },
      delegated.id,
      randomUUID(),
      { ack: true },
    );
  await expect(write(target.self)).rejects.toMatchObject({ status: 404 });
  await expect(write({ tenant: outsider.tenant.id, user: outsider.user.id })).rejects.toMatchObject({ status: 404 });
  const delegatedList = await fixture.json(await fixture.api.request('GET', `${mine}/plans`, fixture.as));
  expect(delegatedList.items).toEqual([]);
  expect(delegatedList.todos).toEqual([expect.objectContaining({ id: delegated.id })]);
  const completed = await fixture.api.request('POST', `${path}/complete`, {
    ...fixture.as,
    ifMatch: delegated.revision,
    body: { values: { ack: true } },
  });
  expect(completed.status, '受托表单应经真实 HTTP 完成').toBe(200);
  expect(await completed.json()).toEqual({ id: delegated.id, revision: delegated.revision + 1, status: 'completed' });
});

it('DEC-1048：导师型方案可保存，但开始时不生成导师任务或待办，失败通知有专用原因', async () => {
  const fixture = await world(database, 'be16-3a-mentor');
  const manager = await fixture.hire('ZZ_BE16_有效上级', fixture.orgA);
  const target = await configure(
    fixture,
    [
      { rule: { type: 'role', role: 'mentor' }, visible: true },
      { rule: { type: 'role', role: 'mentor' }, visible: true, start: 8 },
    ],
    manager.employeeId,
  );
  const plan = await fixture.start(target.staffId, target.orgId);
  expect(await fixture.taskRows(plan.id), '导师类型未开通，不应生成融入任务').toEqual([]);
  expect(plan.failures?.map(({ code }) => code)).toEqual([
    'INTEGRATION_MENTOR_UNAVAILABLE',
    'INTEGRATION_MENTOR_UNAVAILABLE',
  ]);
  const notices = await fixture.run((tx) =>
    tx.execute(sql`
    SELECT kind, payload->>'code' AS code FROM approval_notifications
    WHERE tenant_id = ${fixture.tenantId} AND business_type = 'onboarding_integration'
  `),
  );
  expect(rowsOf(notices)).toEqual([
    { kind: 'message', code: 'INTEGRATION_MENTOR_UNAVAILABLE' },
    { kind: 'message', code: 'INTEGRATION_MENTOR_UNAVAILABLE' },
  ]);
  const user = await account(fixture, manager.employeeId);
  const list = await fixture.json(
    await fixture.api.request('GET', `${mine}/plans`, { tenant: fixture.tenantId, user }),
  );
  expect(list.todos).toEqual([]);
});

it('普通无办理人时保留未完成任务，不授予他人办理权并记录分派失败', async () => {
  const fixture = await world(database, 'be16-3a-empty');
  const target = await configure(fixture, [{ rule: { type: 'role', role: 'direct_manager' }, visible: true }]);
  const plan = await fixture.start(target.staffId, target.orgId);
  const [task] = await fixture.taskRows(plan.id);
  expect(task?.status).toBe('open');
  const notices = await fixture.run((tx) =>
    tx.execute(sql`
    SELECT payload->>'code' AS code FROM approval_notifications
    WHERE tenant_id = ${fixture.tenantId} AND business_type = 'onboarding_integration'
  `),
  );
  expect(rowsOf(notices)).toEqual([{ code: 'INTEGRATION_ASSIGNEE_EMPTY' }]);
  expect((await fixture.api.request('GET', `${mine}/tasks/${task!.id}`, fixture.as)).status).toBe(404);
});

it('AC-ON-BE16-03 按有效组织角色、职位、职务和身份分派，过滤本人不可见任务，撤权后按可见字段分页', async () => {
  const fixture = await world(database, 'be16-3a-selectors');
  const job = async (kind: string, body: object) => {
    const response = await fixture.api.request('POST', `/api/tenant/job/${kind}`, {
      ...fixture.as,
      ifMatch: 0,
      body: { startDate: '2026-01-01', ...body },
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as { id: string };
  };
  const post = await job('posts', { code: 'ZZ_BE16_POST', name: 'ZZ_BE16_POST' });
  const position = await job('positions', {
    code: 'ZZ_BE16_POSITION',
    name: 'ZZ_BE16_POSITION',
    orgId: fixture.orgA,
    postId: post.id,
  });
  const manager = await fixture.hire('ZZ_BE16_多重身份', fixture.orgA, undefined, {
    fields: { employType: 'internal', departmentId: fixture.orgA, positionId: position.id, postId: post.id },
  });
  const user = await account(fixture, manager.employeeId);
  const profile = randomUUID();
  await fixture.run(async (tx) => {
    await tx.execute(sql`INSERT INTO permission_profiles (tenant_id, id, code, name)
      VALUES (${fixture.tenantId}, ${profile}, 'ZZ_BE16_IDENTITY', 'ZZ_BE16_IDENTITY')`);
    await tx.execute(sql`INSERT INTO permission_grants (tenant_id, user_id, profile_id)
      VALUES (${fixture.tenantId}, ${user}, ${profile})`);
  });
  const target = await configure(
    fixture,
    [
      ...['department_head', 'direct_manager', 'hrbp'].map((role) => ({
        rule: { type: 'role', role },
        visible: false,
      })),
      { rule: { type: 'position', id: position.id }, visible: false },
      { rule: { type: 'post', id: post.id }, visible: false },
      { rule: { type: 'identity', id: profile }, visible: false },
      { rule: { type: 'employee' }, visible: true },
    ],
    manager.employeeId,
  );
  const plan = await fixture.start(target.staffId, target.orgId);
  const tasks = await fixture.taskRows(plan.id);
  const list = await fixture.json(
    await fixture.api.request('GET', `${mine}/plans`, { tenant: fixture.tenantId, user }),
  );
  expect(list.items).toEqual([]);
  expect(list.todos.map(({ id }: { id: string }) => id).sort()).toEqual(
    tasks
      .filter(({ employeeVisible }) => !employeeVisible)
      .map(({ id }) => id)
      .sort(),
  );
  const own = await fixture.json(await fixture.api.request('GET', `${mine}/plans`, target.self));
  expect(own.todos).toEqual([
    expect.objectContaining({ id: tasks.find(({ employeeVisible }) => employeeVisible)!.id }),
  ]);
  // F-087-20：分派行仍 active，但身份已撤销，不能再凭旧指派读取任务。
  const revoked = tasks.find((task) => task.assignee.type === 'identity')!;
  expect(list.todos[0].id).toBe(revoked.id);
  await fixture.run((tx) =>
    tx.execute(sql`UPDATE permission_grants SET status='revoked'
      WHERE tenant_id=${fixture.tenantId} AND profile_id=${profile} AND user_id=${user}`),
  );
  const get = (path: string) => fixture.api.request('GET', mine + path, { tenant: fixture.tenantId, user });
  expect.soft((await get(`/tasks/${revoked.id}`)).status).toBe(404);
  const remaining = list.todos.filter(({ id }: { id: string }) => id !== revoked.id);
  expect((await fixture.json(await get('/plans?pageSize=5'))).todos).toEqual(remaining);
  expect((await fixture.json(await get('/plans?page=2&pageSize=5'))).todos).toEqual([]);
  const api = restricted(fixture, { employment: [], plan: [], fields: ['id'] });
  const ids = remaining.map(({ id }: { id: string }) => id).sort();
  for (const sign of [1, -1]) {
    await fixture.run((tx) =>
      tx.execute(sql`UPDATE onboarding_integration_tasks t SET due_on=t.start_on+10+r.pos*${sign}::int
        FROM (SELECT id, row_number() OVER (ORDER BY id)::int AS pos FROM onboarding_integration_tasks
          WHERE plan_id=${plan.id}) r WHERE t.id=r.id`),
    );
    for (const page of [1, 2]) {
      const path = `${mine}/plans?pageSize=3&page=${page}`;
      const { todos } = await fixture.json(await api.request('GET', path, { ...fixture.as, user }));
      expect.soft(todos).toEqual(ids.slice((page - 1) * 3, page * 3).map((id: string) => ({ id })));
    }
  }
});

it('办理纯表单且按当前受托权拒绝旧命令重放和新办理', async () => {
  const fixture = await world(database, 'be16-3a-complete');
  const target = await configure(fixture, [{ rule: { type: 'member', id: fixture.as.user }, visible: false }]);
  const plan = await fixture.start(target.staffId, target.orgId);
  const [task] = await fixture.taskRows(plan.id);
  const path = `${mine}/tasks/${task!.id}`;
  expect((await fixture.api.request('GET', path, fixture.as)).status).toBe(200);
  const ctx = fixture.ctx(task!.revision);
  const deps = { db: fixture.db, authorize: allowAll, clock: () => now };
  const commandId = randomUUID();
  const finish = (key: string, values: Record<string, unknown>, revision = ctx.expectedRevision) =>
    completeIntegrationForm(deps, { ...ctx, expectedRevision: revision }, task!.id, key, values);
  await expect(finish(randomUUID(), { ack: 'true' })).rejects.toMatchObject({ status: 400 });
  await expect(finish(randomUUID(), { ack: false }, 0)).rejects.toMatchObject({ status: 409 });
  const result = await finish(commandId, { ack: false });
  expect(result.body).toEqual({ id: task!.id, revision: task!.revision + 1, status: 'completed' });
  expect((await finish(commandId, { ack: false })).body).toEqual(result.body);
  const lookup = () => fixture.api.request('GET', `/api/tenant/commands/${commandId}/result`, fixture.as);
  expect(await fixture.json(await lookup())).toMatchObject({ businessId: task!.id, revision: task!.revision + 1 });
  await fixture.run((tx) =>
    tx.execute(sql`
    UPDATE onboarding_integration_assignees SET active = false
    WHERE tenant_id = ${fixture.tenantId} AND task_id = ${task!.id} AND user_id = ${fixture.as.user}
  `),
  );
  expect((await fixture.api.request('GET', path, fixture.as)).status).toBe(404);
  expect((await lookup()).status, '撤销受托后，F-120 也不能披露旧任务回执').toBe(404);
  await expect(finish(commandId, { ack: false })).rejects.toMatchObject({ status: 404 });
  await expect(finish(randomUUID(), { ack: false })).rejects.toMatchObject({ status: 404 });
  expect(await fixture.taskRows(plan.id)).toEqual([expect.objectContaining({ result: { ack: false } })]);
});

it('AC-ON-BE16-03：表单审计记录字段前后值且重放不重复，字段或受托撤权后不披露', async () => {
  const fixture = await world(database, 'be16-3a-form-audit');
  const target = await configure(fixture, [{ rule: { type: 'member', id: fixture.as.user }, visible: false }]);
  const plan = await fixture.start(target.staffId, target.orgId);
  const [task] = await fixture.taskRows(plan.id);
  const ctx = fixture.ctx(task!.revision);
  const commandId = randomUUID();
  const values = { ack: false, id: 'ZZ_BE16_FORM_ID', taskStatus: 'ZZ_BE16_FORM_NOTE' };
  const finish = () =>
    completeIntegrationForm(
      { db: fixture.db, authorize: allowAll, clock: () => now },
      ctx,
      task!.id,
      commandId,
      values,
    );
  const events = () =>
    fixture.run((tx) =>
      tx
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.tenantId, fixture.tenantId), eq(auditEvents.commandId, commandId))),
    );
  const receipt = await finish();
  expect(receipt.status).toBe(200);
  const changes = Object.entries(values).map(([code, value]) => ({
    field: `formValues.${code}`,
    from: null,
    to: value,
  }));
  const stored = await events();
  expect(stored).toEqual([
    expect.objectContaining({
      before: expect.objectContaining({ formValues: null }),
      after: expect.objectContaining({ formValues: values }),
      changes: expect.arrayContaining(changes.map((change) => expect.objectContaining(change))),
    }),
  ]);
  expect(await finish()).toMatchObject(receipt);
  expect(await events()).toEqual(stored);

  const rights = { employment: [target.orgId], plan: [target.orgId], fields: [...PLAN_FIELDS] };
  const audit = auditApi(fixture.db, () => now, { authorize: restrictedAuthorizer(rights) });
  const query = { commandId, objectId: plan.id };
  const list = (field?: string) => audit.dataChanges(fixture.as, { ...query, ...(field ? { field } : {}) });
  const detail = () => audit.dataChange(fixture.as, stored[0]!.id);
  expect((await list('formValues.ack')).items).toHaveLength(1);
  const full = await detail();
  expect(full.before).toMatchObject({ formValues: null });
  expect(full.after).toMatchObject({ formValues: values });
  expect(full.changes).toEqual(expect.arrayContaining(changes.map((change) => expect.objectContaining(change))));
  expect(full.content).toContain('ZZ_BE16_FORM_NOTE');
  const expectMasked = async () => {
    const [item] = (await list()).items;
    expect(item).toBeDefined();
    for (const visible of [item!, await detail()]) {
      expect(visible).not.toHaveProperty('before.formValues');
      expect(visible).not.toHaveProperty('after.formValues');
      expect(visible.changes.some(({ field }) => field.startsWith('formValues.'))).toBe(false);
      expect(visible.content).not.toMatch(/ZZ_BE16_FORM_ID|ZZ_BE16_FORM_NOTE/);
    }
    expect((await list('formValues.ack')).items).toEqual([]);
    expect((await list('formValues.taskStatus')).items).toEqual([]);
    expect((await list('taskStatus')).items).toHaveLength(1);
  };
  rights.fields = PLAN_FIELDS.filter((field) => field !== 'formValues');
  await expectMasked();
  rights.fields = [...PLAN_FIELDS];
  expect((await detail()).after).toMatchObject({ formValues: values });

  await fixture.run((tx) =>
    tx.execute(sql`
    UPDATE onboarding_integration_assignees SET active = false
    WHERE tenant_id = ${fixture.tenantId} AND task_id = ${task!.id} AND user_id = ${fixture.as.user}
  `),
  );
  await expectMasked();
});

async function runIntegrationPoll(db: Db, at: string, instances = 1) {
  const errors: unknown[] = [];
  const options = { clock: () => new Date(at), onError: (error: unknown) => errors.push(error) };
  const schedulers = Array.from({ length: instances }, () => startEmploymentActivationScheduler(db, options));
  await Promise.all(schedulers.map((scheduler) => scheduler.stop()));
  return errors;
}

const todosFor = (fixture: World, taskId: string) =>
  fixture.run((tx) =>
    tx
      .select()
      .from(onboardingIntegrationAssignees)
      .where(
        and(
          eq(onboardingIntegrationAssignees.tenantId, fixture.tenantId),
          eq(onboardingIntegrationAssignees.taskId, taskId),
        ),
      ),
  );

const openTaskAudits = (fixture: World, planId: string) =>
  fixture.run((tx) =>
    tx
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.tenantId, fixture.tenantId),
          eq(auditEvents.objectId, planId),
          eq(auditEvents.action, 'onboarding.integration_plan.open_task'),
        ),
      ),
  );

it('AC-ON-02 / AC-ON-BE16-03 HTTP 发起后生产轮询按租户 06:30 和当天任职重算待办，双实例及补跑仅开启一次', async () => {
  const fixture = await world(database, 'be16-3a2-clock', 'Asia/Shanghai');
  const old = await fixture.hire('ZZ_BE16_原上级', fixture.orgA);
  const next = await fixture.hire('ZZ_BE16_新上级', fixture.orgA);
  const oldUser = await account(fixture, old.employeeId);
  const nextUser = await account(fixture, next.employeeId);
  const outsider = await seedTenantWithMember(fixture.db, 'be16-3a2-outsider');
  const target = await configure(
    fixture,
    [
      { rule: { type: 'role', role: 'direct_manager' }, visible: false, start: 8 },
      { rule: { type: 'member', id: oldUser }, visible: false, start: 8 },
      { rule: { type: 'employee' }, visible: true, start: 9 },
    ],
    old.employeeId,
  );
  const started = await fixture.api.request('POST', `${base}/plans`, {
    ...fixture.as,
    ifMatch: 0,
    body: { staffId: target.staffId },
  });
  expect(started.status, '手动发起应创建含第 2 周任务的计划').toBe(201);
  const plan = (await started.json()) as { id: string };
  const [managerTask, revokedTask, laterTask] = (await fixture.taskRows(plan.id)).sort(
    (a, b) => a.sequence - b.sequence,
  );
  expect(managerTask?.startOn).toBe('2026-11-25');
  await fixture.business(target.employeeId, {
    kind: 'transfer',
    mode: 'direct',
    effectiveDate: '2026-11-25',
    fields: { directManagerId: next.employeeId },
  });
  await revokeMembership(fixture.db, { tenantId: fixture.tenantId, userId: oldUser, expectedRevision: 1 }, cmd());

  const readManager = async () => (await fixture.taskRows(plan.id)).find(({ id }) => id === managerTask!.id);
  expect(await runIntegrationPoll(fixture.db, '2026-11-24T22:29:00Z')).toEqual([]);
  expect(await readManager()).toMatchObject({ status: 'scheduled', revision: managerTask!.revision });
  expect(await todosFor(fixture, managerTask!.id)).toEqual([]);

  expect(await runIntegrationPoll(fixture.db, '2026-11-24T22:30:00Z', 2)).toEqual([]);
  expect(await readManager(), '租户 06:30 生产轮询应开启到期任务').toMatchObject({
    status: 'open',
    revision: managerTask!.revision + 1,
  });
  expect(await runIntegrationPoll(fixture.db, '2026-11-24T22:35:00Z')).toEqual([]);
  expect(await todosFor(fixture, managerTask!.id)).toEqual([
    { tenantId: fixture.tenantId, taskId: managerTask!.id, userId: nextUser, active: true },
  ]);
  expect(await todosFor(fixture, revokedTask!.id)).toEqual([]);
  expect((await fixture.taskRows(plan.id)).find(({ id }) => id === laterTask!.id)?.status).toBe('scheduled');
  expect(await openTaskAudits(fixture, plan.id)).toHaveLength(2);
  expect(
    rowsOf(
      await fixture.run((tx) =>
        tx.execute(sql`
    SELECT payload->>'code' AS code FROM approval_notifications
    WHERE tenant_id = ${fixture.tenantId} AND business_type = 'onboarding_integration' AND business_id = ${plan.id}
  `),
      ),
    ),
  ).toEqual([{ code: 'INTEGRATION_ASSIGNEE_EMPTY' }]);

  const at = new Date('2026-11-24T22:35:00Z');
  const api = restricted(fixture, { plan: [], employment: [] }, at);
  const path = `${mine}/tasks/${managerTask!.id}`;
  expect((await api.request('GET', path, { tenant: fixture.tenantId, user: nextUser })).status).toBe(200);
  expect((await api.request('GET', path, { tenant: fixture.tenantId, user: oldUser })).status).toBe(403);
  expect((await api.request('GET', path, { tenant: outsider.tenant.id, user: outsider.user.id })).status).toBe(404);
});

it('AC-ON-BE16-03 生产轮询逐任务提交，失败后继续跨页，离职办理人无待办', async () => {
  const fixture = await world(database, 'be16-3a2-retry');
  const departed = await fixture.hire('ZZ_BE16_离职办理人', fixture.orgA);
  const departedUser = await account(fixture, departed.employeeId);
  const target = await configure(fixture, [
    { rule: { type: 'member', id: departedUser }, visible: false, start: 7 },
    { rule: { type: 'employee' }, visible: true, start: 8 },
  ]);
  const plan = await fixture.start(target.staffId, target.orgId);
  const [first, second] = (await fixture.taskRows(plan.id)).sort((a, b) => a.startOn.localeCompare(b.startOn));
  await fixture.business(departed.employeeId, {
    kind: 'leave',
    mode: 'direct',
    lastWorkDate: '2026-11-23',
    fields: {},
  });

  const { id: _id, taskKey: _key, ...row } = second!;
  // 让失败项和本批其它任务排在待验证任务之前，后者只能由续跑游标取到。
  await fixture.run((tx) =>
    tx.insert(onboardingIntegrationTasks).values(
      Array.from({ length: 100 }, () => ({
        ...row,
        taskKey: randomUUID(),
        startOn: first!.startOn,
      })),
    ),
  );

  const record = audit.recordAudit;
  const spy = vi.spyOn(audit, 'recordAudit').mockImplementation((tx, event) => {
    const after = event.after as { taskId?: string } | undefined;
    if (event.action === 'onboarding.integration_plan.open_task' && after?.taskId === first!.id)
      return Promise.reject(new Error('模拟开启审计暂不可写'));
    return record(tx, event);
  });
  try {
    const errors = await runIntegrationPoll(fixture.db, '2026-11-25T06:35:00Z');
    const state = new Map((await fixture.taskRows(plan.id)).map((task) => [task.id, task.status]));
    expect(state.get(second!.id), '首候选失败后同轮仍须开启后续候选').toBe('open');
    expect(state.get(first!.id)).toBe('scheduled');
    expect(errors).toHaveLength(1);
    expect(await openTaskAudits(fixture, plan.id)).toHaveLength(101);
    expect(await todosFor(fixture, first!.id)).toEqual([]);
    const [notice] = rowsOf<{ count: number }>(
      await fixture.run((tx) =>
        tx.execute(sql`
      SELECT count(*)::int AS count FROM approval_notifications
      WHERE tenant_id = ${fixture.tenantId} AND business_type = 'onboarding_integration' AND business_id = ${plan.id}
    `),
      ),
    );
    expect(notice?.count).toBe(0);
  } finally {
    spy.mockRestore();
  }
  expect(await runIntegrationPoll(fixture.db, '2026-11-25T06:40:00Z')).toEqual([]);
  expect((await fixture.taskRows(plan.id)).find(({ id }) => id === first!.id)?.status).toBe('open');
  expect(await todosFor(fixture, first!.id)).toEqual([]);
  expect(await openTaskAudits(fixture, plan.id)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        after: expect.objectContaining({ taskId: first!.id, code: 'INTEGRATION_ASSIGNEE_EMPTY' }),
      }),
    ]),
  );
}, 60_000);

// 生产轮询扫描库内全部活动租户，额外视角的租户在轮询用例之后创建。
it.each(['本人', '办理人', '无关员工'] as const)('AC-ON-BE16-03 空范围下 %s 按本人和有效指派读取', async (role) => {
  const w = await world(database, 'ZZ_F087_20_' + role);
  const unrelated = await account(w, (await w.hire('ZZ_无关', w.orgA)).employeeId);
  const target = await configure(w, [
    { rule: { type: 'member', id: w.as.user }, visible: false },
    { rule: { type: 'employee' }, visible: true, start: 8 },
  ]);
  const plan = await w.start(target.staffId, target.orgId);
  const tasks = await w.taskRows(plan.id);
  const assigned = tasks.find((task) => !task.employeeVisible)!;
  const visible = tasks.find((task) => task.employeeVisible)!;
  const actor = { 本人: target.self, 办理人: w.as, 无关员工: { ...w.as, user: unrelated } }[role];
  const api = restricted(w, { employment: [], plan: [], fields: ['id', 'status'] });
  const get = (path: string) => api.request('GET', mine + path, actor);
  const todo = { id: assigned.id, status: 'open' };
  expect(await w.json(await get('/plans'))).toEqual({
    items: role === '本人' ? [{ id: plan.id }] : [],
    todos: role === '办理人' ? [todo] : [],
  });
  const detail = await get(`/plans/${plan.id}`);
  if (role === '本人')
    expect(await w.json(detail)).toEqual({ id: plan.id, tasks: [{ id: visible.id, status: 'scheduled' }] });
  else expect(detail.status).toBe(404);
  const task = await get(`/tasks/${assigned.id}`);
  if (role === '办理人') expect(await w.json(task)).toEqual(todo);
  else expect(task.status).toBe(404);
  expect((await get(`/tasks/${visible.id}`)).status).toBe(role === '本人' ? 200 : 404);
});

it('AC-ON-BE16-03 本人办理且不可见截止日时，反转截止日不影响两页待办', async () => {
  const w = await world(database, 'ZZ_F087_20_SELF');
  const target = await configure(
    w,
    Array.from({ length: 5 }, () => ({ rule: { type: 'employee' }, visible: true })),
  );
  const plan = await w.start(target.staffId, target.orgId);
  const ids = (await w.taskRows(plan.id)).map(({ id }) => id).sort();
  expect(ids).toHaveLength(5);
  const api = restricted(w, { employment: [], plan: [], fields: ['id'] });
  for (const sign of [1, -1]) {
    await w.run((tx) =>
      tx.execute(sql`UPDATE onboarding_integration_tasks t SET due_on=t.start_on+10+r.pos*${sign}::int
        FROM (SELECT id, row_number() OVER (ORDER BY id)::int AS pos FROM onboarding_integration_tasks
          WHERE tenant_id=${w.tenantId} AND plan_id=${plan.id}) r WHERE t.tenant_id=${w.tenantId} AND t.id=r.id`),
    );
    for (const page of [1, 2]) {
      const path = `${mine}/plans?pageSize=3&page=${page}`;
      const { todos } = await w.json(await api.request('GET', path, target.self));
      expect.soft(todos).toEqual(ids.slice((page - 1) * 3, page * 3).map((id) => ({ id })));
    }
  }
});

it('AC-ON-BE16-05 撤销办理人身份后催办和任务标识消失，通知按有效项补满并翻页', async () => {
  const w = await world(database, 'ZZ_F087_20_NOTICES');
  const api = tenantApi(w.db, { authorize: undefined, clock: () => now });
  const adminRecord = await bootstrapTenantAdmin(w.db, { tenantId: w.tenantId, userId: w.as.user }, cmd());
  const permissions = { db: w.db, tenant: w.s.tenant, admin: w.s.user, adminRecord, asAdmin: w.as, api };
  const user = await addMember(permissions, 'zz-handler');
  const profile = await createProfile(permissions, 'ZZ_REMIND');
  await makeGrantable(permissions, [profile.id]);
  const granted = await grant(permissions, user.id, profile.id);
  expect(granted.status, await granted.clone().text()).toBe(201);
  const { id, revision } = (await granted.json()) as { id: string; revision: number };
  const target = await configure(w, [
    { rule: { type: 'identity', id: profile.id }, visible: false },
    { rule: { type: 'member', id: user.id }, visible: false },
  ]);
  const plan = await w.start(target.staffId, target.orgId);
  const tasks = await w.taskRows(plan.id);
  const revoked = tasks.find((task) => task.assignee.type === 'identity')!;
  const kept = tasks.find((task) => task.assignee.type === 'member')!;
  for (const task of tasks) {
    const path = `${base}/tasks/${task.id}/remind`;
    await w.json(await w.api.request('POST', path, { ...w.as, ifMatch: task.revision, body: {} }));
  }
  // 两条催办必在首批，后续同一微秒的普通通知同时验证游标精度和同刻顺序。
  const ordinary = rowsOf<{ id: string }>(
    await w.run((tx) =>
      tx.execute(sql`INSERT INTO approval_notifications
          (tenant_id,recipient_user_id,business_type,business_id,kind,channel,command_id,created_at)
        SELECT ${w.tenantId},${user.id},'employment',gen_random_uuid(),'message','inbox',gen_random_uuid()::text,
          '2026-11-20T08:00:00.123456Z'::timestamptz FROM generate_series(1,3) RETURNING id`),
    ),
  )
    .map((row) => row.id)
    .sort();
  const inbox = async (page = 1, pageSize = 2) => {
    const path = `/api/tenant/approval/notifications?page=${page}&pageSize=${pageSize}`;
    const response = await api.request('GET', path, { ...w.as, user: user.id });
    return (await w.json<{ items: { id: string; businessId: string; template: string }[] }>(response)).items;
  };
  const before = await inbox();
  expect(before.map((row) => row.businessId).sort()).toEqual([revoked.id, kept.id].sort());
  expect(before.map((row) => row.template)).toEqual(Array(2).fill('onboarding_integration_remind'));
  const retained = before.find((row) => row.businessId === kept.id)!;
  const revoke = await api.request('POST', `/api/tenant/permission/grants/${id}/revoke`, {
    ...w.as,
    ifMatch: revision,
  });
  expect(await w.json(revoke)).toMatchObject({ status: 'revoked' });
  expect.soft(JSON.stringify(await inbox(1, 10))).not.toContain(revoked.id);
  expect.soft((await inbox()).map((row) => row.id)).toEqual([retained.id, ordinary[0]]);
  expect.soft((await inbox(2)).map((row) => row.id)).toEqual(ordinary.slice(1));
  expect.soft(await inbox(3)).toEqual([]);
});
