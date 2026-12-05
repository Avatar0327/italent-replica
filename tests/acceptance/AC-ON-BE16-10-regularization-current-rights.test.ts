/**
 * F-617c AC-ON-BE16-10（第 2 轮 P2-1/2/3）：首发、批准回执、F-120 回查与重放都按当前授权复核（DEC-1016）。
 * 全程走 HTTP 与生产回执调度器；零写入按业务头、审批实例、绑定、台账与两侧 outbox 逐表核对。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { restrictedAuthorizer } from './support/integration-plans-world.js';
import { regularizationWorld } from './support/integration-regularization-world.js';
import { tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const world = (label: string) => regularizationWorld(database().db, label);
const resultOf = (commandId: string) => `/api/tenant/commands/${commandId}/result`;

type Request = { action: string; resource: string; fields: string[] };
const OBJECT_CREATE = (r: Request) => r.action === 'object.create' && r.resource === 'TenantBase.EmploymentRecord';
const CREATE_BUTTON = (r: Request) => r.resource.includes('Employment.Create');
const SUBMIT_BUTTON = (r: Request) => r.resource.includes('Employment.Submit');
const DATE_FIELD = (r: Request) => r.action === 'object.create' && r.fields.includes('effectiveDate');

describe('AC-ON-BE16-10 批准回执按发起人当前权限复核（P2-1）', () => {
  it.each([
    ['对象新增权', OBJECT_CREATE],
    ['Employment.Create 按钮', CREATE_BUTTON],
    ['Employment.Submit 按钮', SUBMIT_BUTTON],
    ['转正日期字段写权', DATE_FIELD],
  ])('撤掉%s：回执标 discarded、任务仍待办，恢复权限后不补结算', async (_name, denied) => {
    const w = await world(`receipt-${_name}`);
    const { plan, task, businessId } = await w.launched('f617c-receipt-rights');
    await w.approveAll(businessId);
    await w.schedule(w.deny(denied));
    expect(await w.bindings()).toEqual([expect.objectContaining({ result: 'discarded' })]);
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision + 1 });
    await w.schedule();
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision + 1 });
    expect(await w.bindings()).toEqual([expect.objectContaining({ result: 'discarded' })]);
    expect(w.errors).toEqual([]);
  });
});

describe('AC-ON-BE16-10 首发按实际业务载荷验字段写权（P2-2）', () => {
  it('缺转正日期字段写权：403，业务头、审批实例、绑定、台账与两侧 outbox 均零新增', async () => {
    const w = await world('date-field');
    const { plan, task } = await w.startPlan();
    const before = await w.counts();
    const denied = await w.launchWith(w.restricted(DATE_FIELD), task.id, task.revision, w.hr.id, 'f617c-date-field');
    expect(denied.status, await denied.clone().text()).toBe(403);
    expect(await w.counts()).toEqual(before);
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision });
    const allowed = await w.launch(task.id, task.revision, 'f617c-date-field-ok');
    expect(allowed.status, await allowed.clone().text()).toBe(200);
  });
});

describe('AC-ON-BE16-10 F-120 回查与重放按现权复核（P2-3）', () => {
  it('现权下回查 200 最小摘要；撤业务授权后回查与重放都拒绝，且无新增写入', async () => {
    const w = await world('lookup');
    const { task } = await w.startPlan();
    const launched = await w.launch(task.id, task.revision, 'f617c-lookup');
    expect(launched.status, await launched.clone().text()).toBe(200);
    const lookup = await w.request(w.hr.id, 'GET', resultOf('f617c-lookup'));
    expect(lookup.status, await lookup.clone().text()).toBe(200);
    expect(await lookup.json()).toMatchObject({
      commandId: 'f617c-lookup',
      status: 'succeeded',
      businessId: task.id,
      httpStatus: 200,
    });
    const after = await w.counts();
    const api = w.restricted(OBJECT_CREATE);
    const denied = await api.request('GET', resultOf('f617c-lookup'), { tenant: w.tenant.id, user: w.hr.id });
    expect(denied.status, await denied.clone().text()).toBe(404);
    const replay = await w.launchWith(api, task.id, task.revision, w.hr.id, 'f617c-lookup');
    expect(replay.status).toBe(403);
    expect(await w.counts()).toEqual(after);
  });

  it('撤办理关系后：回查按不存在处理，重放被拒', async () => {
    const w = await world('lookup-relation');
    const { task } = await w.startPlan();
    const launched = await w.launch(task.id, task.revision, 'f617c-lookup-relation');
    expect(launched.status, await launched.clone().text()).toBe(200);
    await w.rows(sql`UPDATE onboarding_integration_assignees SET active=false
      WHERE tenant_id=${w.tenant.id} AND task_id=${task.id}::uuid`);
    const lookup = await w.request(w.hr.id, 'GET', resultOf('f617c-lookup-relation'));
    expect(lookup.status, await lookup.clone().text()).toBe(404);
    const replay = await w.launch(task.id, task.revision, 'f617c-lookup-relation');
    expect(replay.status).toBeGreaterThanOrEqual(400);
    expect(replay.status).toBeLessThan(500);
  });
});

describe('AC-ON-BE16-10 融入办理关系与范围：每一种失效都零写入（P2-8）', () => {
  it('HR 的任职数据范围外：404 且零写入；恢复范围后同一任务仍可办理', async () => {
    const w = await world('scope');
    const { plan, task } = await w.startPlan();
    const before = await w.counts();
    const outside = tenantApi(database().db, {
      clock: w.clock,
      authorize: restrictedAuthorizer({ employment: [], plan: 'all' }),
    });
    const denied = await w.launchWith(outside, task.id, task.revision, w.hr.id, 'f617c-scope-out');
    expect(denied.status, await denied.clone().text()).toBe(404);
    expect(await w.counts()).toEqual(before);
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision });
    const allowed = await w.launch(task.id, task.revision, 'f617c-scope-in');
    expect(allowed.status, await allowed.clone().text()).toBe(200);
  });

  it('动态办理关系：部门负责人换人后，旧负责人即使关系行仍有效也被拒，零写入', async () => {
    const w = await world('dynamic');
    const { plan, task } = await w.startPlan({ type: 'role', role: 'department_head' });
    const successor = await w.person('新部门负责人', w.department);
    await w.setOrgRoles(w.department, { head: successor.employeeId });
    const before = await w.counts();
    const denied = await w.launch(task.id, task.revision, 'f617c-dynamic-old', w.head.userId);
    expect(denied.status, await denied.clone().text()).toBe(404);
    expect(await w.counts()).toEqual(before);
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision });
  });

  it('员工本人不可见的本人任务：本人办理被拒，零写入', async () => {
    const w = await world('hidden');
    const { plan, task } = await w.startPlan(w.staff.userId);
    await w.rows(sql`UPDATE onboarding_integration_tasks SET employee_visible=false
      WHERE tenant_id=${w.tenant.id} AND id=${task.id}::uuid`);
    const before = await w.counts();
    const denied = await w.launch(task.id, task.revision, 'f617c-hidden', w.staff.userId);
    expect(denied.status, await denied.clone().text()).toBe(404);
    expect(await w.counts()).toEqual(before);
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision });
  });

  it('审批节点的审批人借不到融入办理权：不能发起、不能回查，响应不披露业务单与实例', async () => {
    const w = await world('borrow');
    const { task, businessId, binding } = await w.launched('f617c-borrow');
    const before = await w.counts();
    const denied = await w.launch(task.id, task.revision, 'f617c-borrow-head', w.head.userId);
    const lookup = await w.request(w.head.userId, 'GET', resultOf('f617c-borrow'));
    const replay = await w.launch(task.id, task.revision, 'f617c-borrow', w.head.userId);
    for (const response of [denied, lookup, replay]) {
      expect(response.status).toBe(404);
      const text = await response.text();
      for (const secret of [businessId, binding.instanceId, 'f617c-borrow']) expect(text).not.toContain(secret);
    }
    expect(await w.counts()).toEqual(before);
  });
});
