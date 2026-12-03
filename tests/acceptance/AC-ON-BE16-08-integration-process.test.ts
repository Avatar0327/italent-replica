import { randomUUID } from 'node:crypto';
import {
  approvalInstances,
  approvalProcesses,
  approvalProcessVersions,
  eq,
  onboardingIntegrationPlans,
  onboardingIntegrationTasks,
  pgErrorCode,
  sql,
  withTenant,
  type Db,
} from '@italent/db';
import { APPROVAL_TYPES } from '@italent/domain';
import { createTestDb, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import * as poolInput from '../../apps/api/src/modules/onboarding/integration-pool-input.js';
import { base, day, world } from './support/integration-plans-world.js';
import { seedTenantWithMember, tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const poolPath = `${base}/task-pool`;
const approvalType = 'transfer';
const form = { type: 'form', fields: [] };
const process = { type: 'process', approvalType };
const unavailable = { details: { reason: 'INTEGRATION_PROCESS_UNAVAILABLE' } };
const table = sql`onboarding_integration_process_bindings`;
const category = (assessment: string | null) => (assessment ? 'probation_assessment' : 'administrative');

const poolBody = (code: string, action: unknown = form, poolCategory = 'administrative') => ({
  code,
  name: code,
  category: poolCategory,
  action,
});

function requests(db: Db, as: { tenant: string; user: string }) {
  const api = tenantApi(db);
  return (method: string, path: string, body?: unknown, ifMatch = 0) =>
    api.request(method, path, { ...as, body, ifMatch });
}

async function requireUnavailable(response: Response, status: 400 | 409) {
  expect(response.status, '流程动作未开放时必须拒绝，且不能降级成表单任务').toBe(status);
  expect(await response.json()).toMatchObject({
    error: { code: status === 400 ? 'VALIDATION_FAILED' : 'CONFLICT', ...unavailable },
  });
}

it('AC-ON-BE16-08 升级保留旧动作，旧行没有流程类型和绑定，两类考核及表单仍能改写和新建', async () => {
  // 0252 是本片前最后一条迁移。升级前以原表列造历史数据。
  const handle = await createTestDb({ migrateBefore: '_f605_exit_import_provinces' });
  try {
    const { db } = handle;
    const { tenant, user } = await seedTenantWithMember(db, 'f617a_upgrade');
    const run = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, tenant.id, fn);
    const request = requests(db, { tenant: tenant.id, user: user.id });
    const legacy = [null, 'probation', 'regularization'].map((assessment, index) => ({
      id: randomUUID(),
      code: `LEGACY_${index}`,
      assessment,
      action: assessment ? { type: 'assessment', assessmentType: assessment, name: '旧考核' } : form,
    }));
    for (const { id, code, assessment } of legacy)
      await run((tx) =>
        tx.execute(sql`
        INSERT INTO onboarding_integration_task_pool
          (tenant_id, id, code, name, category, assessment_type, assessment_name, form_fields, created_by, updated_by)
        VALUES (${tenant.id}, ${id}, ${code}, ${code}, ${category(assessment)}, ${assessment},
          ${assessment ? '旧考核' : null}, ${assessment ? null : '[]'}::jsonb, ${user.id}, ${user.id})`),
      );
    await handle.migrate();
    for (const { id, code, assessment, action } of legacy) {
      const detail = await request('GET', `${poolPath}/${id}`);
      expect(detail.status).toBe(200);
      expect(await detail.json()).toMatchObject({ action, revision: 1 });
      const edited = assessment
        ? { ...action, name: '改后考核' }
        : {
            type: 'form',
            fields: [{ code: 'ack', label: '确认', kind: 'boolean', required: true }],
          };
      const patch = await request('PATCH', `${poolPath}/${id}`, { action: edited }, 1);
      expect(patch.status, await patch.clone().text()).toBe(200);
      expect(await (await request('GET', `${poolPath}/${id}`)).json()).toMatchObject({ action: edited, revision: 2 });
      const create = await request('POST', poolPath, poolBody(`NEW_${code}`, edited, category(assessment)));
      expect(create.status, await create.clone().text()).toBe(201);
    }
    const [structure] = await run(async (tx) =>
      rowsOf<{ binding: string | null }>(
        await tx.execute(sql`SELECT to_regclass('onboarding_integration_process_bindings')::text AS binding`),
      ),
    );
    expect(structure?.binding, '迁移须建立独立的流程关联存储').toBe('onboarding_integration_process_bindings');
    expect(await run(async (tx) => rowsOf(await tx.execute(sql`SELECT * FROM ${table}`)))).toEqual([]);
    expect(
      await run(async (tx) =>
        rowsOf(
          await tx.execute(sql`
      SELECT count(*)::int AS count FROM onboarding_integration_task_pool WHERE process_approval_type IS NULL`),
        ),
      ),
    ).toEqual([{ count: 6 }]);
  } finally {
    await handle.close();
  }
});

it('AC-ON-BE16-08 数据库动作三选一，公开创建和编辑仍拒绝流程动作', async () => {
  const { db } = database();
  const { tenant, user } = await seedTenantWithMember(db, 'f617a_pool');
  const request = requests(db, { tenant: tenant.id, user: user.id });
  await requireUnavailable(await request('POST', poolPath, poolBody('PROCESS', process)), 400);
  const created = await request('POST', poolPath, poolBody('FORM'));
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  await requireUnavailable(await request('PATCH', `${poolPath}/${id}`, { action: process }, 1), 400);
  expect(await (await request('GET', `${poolPath}/${id}`)).json()).toMatchObject({ action: form, revision: 1 });

  const write = (change: ReturnType<typeof sql>) =>
    withTenant(db, tenant.id, (tx) =>
      tx.execute(sql`
    UPDATE onboarding_integration_task_pool SET ${change} WHERE id = ${id}`),
    );
  const expose = sql`form_fields = NULL, process_approval_type = ${approvalType}`;
  for (const change of [
    sql`process_approval_type = ${approvalType}`,
    sql`assessment_type = 'probation', ${expose}`,
    sql`assessment_name = '混入考核名称', ${expose}`,
    sql`category = 'probation_assessment', assessment_type = 'regularization', assessment_name = '考核', ${expose}`,
    sql`form_fields = NULL`,
    sql`form_fields = NULL, process_approval_type = ' '`,
  ])
    expect(await write(change).then(() => 'ok', pgErrorCode), '互斥 CHECK 拒绝混用或没有动作的行').toBe('23514');
  await write(expose);
  expect(await (await request('GET', `${poolPath}/${id}`)).json()).toMatchObject({ action: process, revision: 1 });
  const restored = await request('PATCH', `${poolPath}/${id}`, { action: form }, 1);
  expect(restored.status, await restored.clone().text()).toBe(200);
  expect(await (await request('GET', `${poolPath}/${id}`)).json()).toMatchObject({ action: form, revision: 2 });
});

async function formScheme(w: Awaited<ReturnType<typeof world>>) {
  const request = requests(w.db, w.as);
  const pool = await request('POST', poolPath, poolBody('F617A_FORM'));
  expect(pool.status).toBe(201);
  const { id: poolTaskId } = (await pool.json()) as { id: string };
  const org = await w.s.org('流程准入测试部', { establishedOn: '2026-01-01' });
  const scheme = {
    name: { 'zh-CN': '流程准入测试方案' },
    orgIds: [org.id],
    stages: [
      {
        name: '办理阶段',
        start: day(1),
        due: day(10),
        tasks: [
          {
            poolTaskId,
            start: day(1),
            due: day(10),
            assignee: { type: 'member', id: w.as.user },
            employeeVisible: true,
            reminder: { mode: 'inherit' },
          },
        ],
      },
    ],
  };
  const saved = await request('POST', `${base}/schemes`, scheme);
  expect(saved.status, await saved.clone().text()).toBe(201);
  return { poolTaskId, org, scheme, request };
}

it('AC-ON-BE16-08 绕过配置写入后，禁止挂接和新计划；既有快照继续按原表单办理', async () => {
  const w = await world(database, 'f617a_bypass');
  const { poolTaskId, org, scheme, request } = await formScheme(w);
  const initial = await w.start(await w.staff('原表单员工', org.id), org.id);
  const [task] = await w.taskRows(initial.id);
  await w.run((tx) =>
    tx.execute(sql`
    UPDATE onboarding_integration_task_pool SET form_fields = NULL, process_approval_type = ${approvalType}
    WHERE id = ${poolTaskId}`),
  );
  await requireUnavailable(
    await request('POST', `${base}/schemes`, {
      ...scheme,
      name: { 'zh-CN': '拒绝的新方案' },
      orgIds: [w.orgA],
      priority: 1,
    }),
    400,
  );
  const staffId = await w.staff('禁止启用流程的员工', org.id);
  await requireUnavailable(await request('POST', `${base}/plans`, { staffId }), 409);
  expect(
    await w.run((tx) =>
      tx.select().from(onboardingIntegrationPlans).where(eq(onboardingIntegrationPlans.staffId, staffId)),
    ),
  ).toEqual([]);
  const completed = await request(
    'POST',
    `/api/tenant/onboarding/my/integration/tasks/${task!.id}/complete`,
    { values: {} },
    task!.revision,
  );
  expect(completed.status, await completed.clone().text()).toBe(200);
  expect(await completed.json()).toMatchObject({ status: 'completed' });
});

it('AC-ON-BE16-08 直接写入流程快照后，既有办理入口不会把它当空表单完成', async () => {
  const w = await world(database, 'f617a_snapshot');
  const { org, request } = await formScheme(w);
  const plan = await w.start(await w.staff('流程快照员工', org.id), org.id);
  const [task] = await w.taskRows(plan.id);
  await w.run((tx) =>
    tx
      .update(onboardingIntegrationTasks)
      .set({ action: { ...process, assessmentType: null, formFields: [] } })
      .where(eq(onboardingIntegrationTasks.id, task!.id)),
  );
  await requireUnavailable(
    await request(
      'POST',
      `/api/tenant/onboarding/my/integration/tasks/${task!.id}/complete`,
      { values: {} },
      task!.revision,
    ),
    409,
  );
  expect(await w.taskRows(plan.id)).toMatchObject([{ id: task!.id, status: 'open', revision: task!.revision }]);
});

async function bindingFixture(label: string) {
  const w = await world(database, label);
  const plan = await w.start(await w.staff('流程关联测试员工', w.orgA), w.orgA);
  const tasks = await w.taskRows(plan.id);
  const instances = await w.run(async (tx) => {
    const [p] = await tx
      .insert(approvalProcesses)
      .values({
        tenantId: w.tenantId,
        code: 'F617A',
        approvalType,
        objectCode: APPROVAL_TYPES[approvalType].objectCode,
        createdBy: w.as.user,
      })
      .returning();
    const [v] = await tx
      .insert(approvalProcessVersions)
      .values({
        tenantId: w.tenantId,
        processId: p!.id,
        versionNo: 1,
        name: '流程关联测试',
        createdBy: w.as.user,
      })
      .returning();
    return tx
      .insert(approvalInstances)
      .values(
        Array.from({ length: 3 }, () => ({
          tenantId: w.tenantId,
          processId: p!.id,
          versionId: v!.id,
          approvalType,
          objectCode: p!.objectCode,
          businessType: 'employment',
          businessId: randomUUID(),
          initiatorUserId: w.as.user,
          title: '关联用审批实例',
        })),
      )
      .returning();
  });
  const row = (index: number, launchNo = 1) => ({
    tenantId: w.tenantId,
    taskId: tasks[0]!.id,
    launchNo,
    instanceId: instances[index]!.id,
    businessId: instances[index]!.businessId,
  });
  const add = (binding: ReturnType<typeof row>) =>
    w
      .run((tx) =>
        tx.execute(sql`
    INSERT INTO ${table}
      (tenant_id, task_id, launch_no, approval_type, business_type, business_id, approval_instance_id)
    VALUES (${binding.tenantId}, ${binding.taskId}, ${binding.launchNo}, ${approvalType},
      'employment', ${binding.businessId}, ${binding.instanceId})`),
      )
      .then(() => 'ok', pgErrorCode);
  const list = () =>
    w.run(async (tx) =>
      rowsOf(
        await tx.execute(sql`
    SELECT approval_instance_id AS "instanceId", approval_receipt_revision AS "receiptRevision",
      approval_receipt_result AS "receiptResult" FROM ${table} ORDER BY launch_no`),
      ),
    );
  return { ...w, row, add, list };
}

it('AC-ON-BE16-08 绑定代数、实例和业务单分别唯一，同租户双外键与强制 RLS 生效', async () => {
  const a = await bindingFixture('f617a_bind_a');
  const b = await bindingFixture('f617a_bind_b');
  const first = a.row(0);
  const second = a.row(1, 2);
  const foreign = b.row(0);
  expect(await a.add(first)).toBe('ok');
  expect(await a.add(second)).toBe('ok');
  expect(await b.add(foreign)).toBe('ok');
  expect(await a.add(a.row(2)), '同任务发起代数不可重复').toBe('23505');
  expect(await a.add({ ...a.row(2, 3), instanceId: first.instanceId }), '同审批实例只能绑定一次').toBe('23505');
  expect(await a.add({ ...a.row(2, 3), businessId: first.businessId }), '同业务单只能绑定一次').toBe('23505');
  expect(await a.add({ ...a.row(2, 3), taskId: foreign.taskId }), '任务外键必须同租户').toBe('23503');
  expect(await a.add({ ...a.row(2, 3), instanceId: foreign.instanceId }), '实例外键必须同租户').toBe('23503');
  expect(await a.add({ ...foreign, launchNo: 2 }), 'RLS 拒绝写入外租户').toBe('42501');

  await a.run((tx) =>
    tx.execute(sql`UPDATE ${table} SET approval_receipt_revision = 4,
    approval_receipt_result = 'discarded' WHERE approval_instance_id = ${first.instanceId}`),
  );
  expect(await a.list()).toEqual([
    { instanceId: first.instanceId, receiptRevision: 4, receiptResult: 'discarded' },
    { instanceId: second.instanceId, receiptRevision: null, receiptResult: null },
  ]);
  expect(await b.list()).toEqual([{ instanceId: foreign.instanceId, receiptRevision: null, receiptResult: null }]);
  expect(
    await a.run(async (tx) =>
      rowsOf(
        await tx.execute(sql`
    SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class
    WHERE oid = 'onboarding_integration_process_bindings'::regclass`),
      ),
    ),
  ).toEqual([{ enabled: true, forced: true }]);
});

it('AC-ON-BE16-08 全局类型、缺失适配器、占位适配器和停用适配器均不准入', () => {
  type Resolve = typeof poolInput.integrationProcessAdapterFor;
  // 基线只有关闭分支。缺省仍按关闭处理，红测证据来自真实的办理请求和迁移断言。
  const resolve: Resolve = Object.hasOwn(poolInput, 'integrationProcessAdapterFor')
    ? poolInput.integrationProcessAdapterFor
    : () => undefined;
  const adapter = {
    businessType: 'employment',
    locate: async () => null,
    authorizeLaunch: async () => {},
    checkDuplicate: async () => {},
    launch: async () => {
      throw new Error('仅测试准入，不能调用发起');
    },
    authorizeReceipt: async () => {},
    canResubmit: async () => false,
    close: async () => 'preserved' as const,
  } as const;
  expect(APPROVAL_TYPES[approvalType]).toBeDefined();
  expect(resolve(approvalType)).toBeUndefined();
  expect(resolve(approvalType, { transfer: { enabled: true } })).toBeUndefined();
  expect(
    resolve(approvalType, { transfer: { enabled: true, adapter: { businessType: 'employment' } } }),
  ).toBeUndefined();
  expect(resolve(approvalType, { transfer: { enabled: false, adapter } })).toBeUndefined();
  expect(resolve('process_a', { process_a: { enabled: true, adapter } })).toBeUndefined();
  expect(resolve('probation_assessment', { probation_assessment: { enabled: true, adapter } })).toBeUndefined();
  expect(resolve(approvalType, { transfer: { enabled: true, adapter } })).toBe(adapter);
});
