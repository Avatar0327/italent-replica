import { and, auditEvents, eq, grantMembership, sql } from '@italent/db';
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import { completeIntegrationForm } from '../../apps/api/src/modules/onboarding/integration-task-complete.js';
import { auditApi } from './AC-AUD-support.js';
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
import { allowAll, cmd, seedTenantWithMember } from './support/tenant-api.js';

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
            start: day(start),
            due: day(21),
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

it('本人 HTTP 只见本人可见任务，受托人只见所托任务，不开放办理写入口', async () => {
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
  expect(
    (
      await fixture.api.request('POST', `${path}/complete`, {
        ...fixture.as,
        ifMatch: 1,
        body: { values: { ack: true } },
      })
    ).status,
  ).toBe(404);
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

it('按有效组织角色、职位、职务和身份逐任务分派，并过滤本人不可见任务', async () => {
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
