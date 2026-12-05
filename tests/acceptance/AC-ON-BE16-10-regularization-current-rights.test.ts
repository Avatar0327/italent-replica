/**
 * F-617c AC-ON-BE16-10（第 2 轮 P2-1/2/3）：首发、批准回执、F-120 回查与重放都按当前授权复核（DEC-1016）。
 * 全程走 HTTP 与生产回执调度器；零写入按业务头、审批实例、绑定、台账与两侧 outbox 逐表核对。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { useSubjectMapping } from './support/f048.js';
import { EMPLOYMENT, PLAN, PLAN_FIELDS, restrictedAuthorizer } from './support/integration-plans-world.js';
import { regularizationWorld, type RegularizationWorld } from './support/integration-regularization-world.js';
import { tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const mapSubjects = useSubjectMapping();
const world = (label: string) => regularizationWorld(database().db, label);
const resultOf = (commandId: string) => `/api/tenant/commands/${commandId}/result`;
const apiWith = (w: RegularizationWorld, authorize: Authorizer) =>
  tenantApi(database().db, { clock: w.clock, authorize });
/** 只撤任职数据范围：融入计划范围与其余授权齐全。 */
const outOfScope = (employment: string[] = []) => restrictedAuthorizer({ employment, plan: 'all' });
/** 任职数据范围只有“使用用户”维度（本人建的员工与业务），其余同 outOfScope。 */
const ownRecordsOnly = (creatorId: string) => {
  const authorize: Authorizer = () => true;
  const using = { dimension: 'using_user' as const, orgIds: [], personIds: [], creatorId };
  registerScopeProvider(authorize, {
    authorize: async () => true,
    fields: async (_tenant, _user, code) => new Set(code === PLAN ? PLAN_FIELDS : ['*']),
    scope: async ({ objectCode }) =>
      objectCode === EMPLOYMENT
        ? { ...EMPTY_SCOPE, hasDataPermission: true, terms: [using] }
        : { ...EMPTY_SCOPE, all: true, hasDataPermission: true },
  });
  return authorize;
};
const errorOf = async (response: Response) =>
  ((await response.json()) as { error: { code: string; details?: { reason?: string } } }).error;
/** F-120 成功摘要的完整形状：只披露融入任务，不带业务单与审批实例。 */
const summary = (commandId: string, taskId: string, revision: number) => ({
  commandId,
  commandType: 'POST /api/tenant/onboarding/my/integration/tasks/:id/complete',
  businessId: taskId,
  businessType: null,
  revision,
  status: 'succeeded',
  httpStatus: 200,
  completedAt: expect.any(String),
});

type Request = { action: string; resource: string; fields: string[] };
const OBJECT_CREATE = (r: Request) => r.action === 'object.create' && r.resource === 'TenantBase.EmploymentRecord';
const CREATE_BUTTON = (r: Request) => r.resource.includes('Employment.Create');
const SUBMIT_BUTTON = (r: Request) => r.resource.includes('Employment.Submit');
const DATE_FIELD = (r: Request) => r.action === 'object.create' && r.fields.includes('effectiveDate');

describe('AC-ON-BE16-10 批准回执按发起人当前权限复核（P2-1）', () => {
  const denying = (denied: (r: Request) => boolean) => (w: RegularizationWorld) => w.deny(denied);
  it.each([
    ['对象新增权', denying(OBJECT_CREATE)],
    ['Employment.Create 按钮', denying(CREATE_BUTTON)],
    ['Employment.Submit 按钮', denying(SUBMIT_BUTTON)],
    ['转正日期字段写权', denying(DATE_FIELD)],
    ['任职数据范围（其余权限齐全）', () => outOfScope()],
  ])('撤掉%s：回执持久标 discarded、任务仍待办，回查与重放都拒绝，恢复后不补结算', async (name, revoke) => {
    const w = await world(`receipt-${name}`);
    const { plan, task, businessId } = await w.launched('f617c-receipt-rights');
    await w.approveAll(businessId);
    const api = apiWith(w, revoke(w));
    await w.schedule(revoke(w));
    const discarded = [expect.objectContaining({ result: 'discarded' })];
    expect(await w.bindings()).toEqual(discarded);
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision + 1 });
    const lookup = await api.request('GET', resultOf('f617c-receipt-rights'), { tenant: w.tenant.id, user: w.hr.id });
    expect(lookup.status, await lookup.clone().text()).toBe(404);
    const before = await w.counts();
    const replay = await w.launchWith(api, task.id, task.revision, w.hr.id, 'f617c-receipt-rights');
    expect([403, 404]).toContain(replay.status);
    expect(await w.counts()).toEqual(before);
    await w.schedule();
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision + 1 });
    expect(await w.bindings()).toEqual(discarded);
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
    expect(await lookup.json()).toEqual(summary('f617c-lookup', task.id, task.revision + 1));
    const after = await w.counts();
    const api = w.restricted(OBJECT_CREATE);
    const denied = await api.request('GET', resultOf('f617c-lookup'), { tenant: w.tenant.id, user: w.hr.id });
    expect(denied.status, await denied.clone().text()).toBe(404);
    const replay = await w.launchWith(api, task.id, task.revision, w.hr.id, 'f617c-lookup');
    expect(replay.status).toBe(403);
    expect(await w.counts()).toEqual(after);
  });

  it('同一任务两代各自回查到本代结果；台账命令没有对应绑定时即使现权齐全也 404', async () => {
    const w = await world('lookup-generations');
    const first = await w.launched('f617c-gen-a');
    await w.approveAs(first.businessId, w.staff.userId);
    await w.decideAs(first.businessId, w.head.userId, 'disagree');
    const current = await w.readTask(first.plan.id);
    const second = await w.launch(current.id, current.revision, 'f617c-gen-b');
    expect(second.status, await second.clone().text()).toBe(200);
    const generations = [
      ['f617c-gen-a', first.task.revision + 1],
      ['f617c-gen-b', current.revision + 1],
    ] as const;
    for (const [commandId, revision] of generations) {
      const lookup = await w.request(w.hr.id, 'GET', resultOf(commandId));
      expect(lookup.status, await lookup.clone().text()).toBe(200);
      expect(await lookup.json()).toEqual(summary(commandId, current.id, revision));
    }
    await w.rows(sql`INSERT INTO command_ledger (tenant_id, command_id, request_hash, response_status, response_body,
        created_at, actor_user_id, command_type)
      SELECT tenant_id, 'f617c-orphan', request_hash, response_status, response_body, created_at, actor_user_id,
        command_type FROM command_ledger WHERE tenant_id=${w.tenant.id} AND command_id='f617c-gen-b'`);
    const orphan = await w.request(w.hr.id, 'GET', resultOf('f617c-orphan'));
    expect(orphan.status, await orphan.clone().text()).toBe(404);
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
  it('HR 的任职数据范围外：有无预计试用结束日都是同形 404 且零写入；范围内缺结束日才报缺日期', async () => {
    const w = await world('scope');
    const due = await w.startPlan();
    const regular = await w.planFor((await w.person('融入正式员工', w.department)).employeeId);
    const before = await w.counts();
    const bodies: unknown[] = [];
    for (const { task } of [due, regular]) {
      const denied = await w.launchWith(apiWith(w, outOfScope()), task.id, task.revision);
      expect(denied.status, await denied.clone().text()).toBe(404);
      bodies.push(await denied.json());
    }
    expect(bodies[1]).toEqual(bodies[0]);
    expect(await w.counts()).toEqual(before);
    const missing = await w.launch(regular.task.id, regular.task.revision, 'f617c-scope-regular');
    expect((await errorOf(missing)).details?.reason).toBe('PROBATION_END_DATE_MISSING');
    const allowed = await w.launch(due.task.id, due.task.revision, 'f617c-scope-in');
    expect(allowed.status, await allowed.clone().text()).toBe(200);
  });

  // DEC-177：员工当前在范围内时整条任职链可见，只有“使用用户”维度会让联动目标单独落在范围外：
  // 员工主档与转正单由 HR 建（首发的员工范围、业务写范围都通过），在途调动草稿由别人建。
  it('即时批准触发的联动改写落在 HR 任职范围外：404 LINKED_RECORD_OUT_OF_SCOPE，整笔回滚', async () => {
    const w = await world('linkage');
    mapSubjects(() => [w.head.employeeId]);
    const due = await w.probationer('融入到期员工', { endDate: '2026-09-20', createdBy: w.hr.id });
    const away = await w.org(`融入调入部门${uniqueSuffix()}`);
    const actor = await w.member('调动发起人');
    await w.application(due.employeeId, { departmentId: away }, { effectiveDate: '2026-10-15', actor });
    await w.startPlan();
    const { task } = await w.planFor(due.employeeId);
    await w.immediateProcess();
    const before = await w.counts();
    const denied = await w.launchWith(apiWith(w, ownRecordsOnly(w.hr.id)), task.id, task.revision);
    const text = await denied.clone().text();
    expect(denied.status, text).toBe(404);
    expect((await errorOf(denied)).code, text).toBe('LINKED_RECORD_OUT_OF_SCOPE');
    expect(await w.counts()).toEqual(before);
    const allowed = await w.launch(task.id, task.revision, 'f617c-linkage-full');
    expect(allowed.status, await allowed.clone().text()).toBe(200);
  });

  // 发起 HR 是实例发起人，按审批中心参与人规则（disclosure.ts assertCanOpen）可看本单，与原转正入口一致；
  // 这里核对的是只有融入权、不是参与人也看不到源业务的人。
  it('真实审批节点：只有融入办理权的 HR 不能审批；缺源业务可见性时实例与关联都不披露', async () => {
    const w = await world('node');
    const { businessId, binding } = await w.launched('f617c-node');
    const view = await w.instanceOf(businessId);
    const node = w.pending(view).find((item) => item.assigneeUserId === w.staff.userId)!;
    const outside = apiWith(w, outOfScope());
    const peer = await w.member('融入协办人');
    const read = (path: string) => outside.request('GET', path, { tenant: w.tenant.id, user: peer });
    const responses = [
      await w.taskAction(w.hr.id, node.id, 'approve', view.revision, { comment: '合成意见' }),
      await outside.request('POST', `/api/tenant/approval/tasks/${node.id}/approve`, {
        tenant: w.tenant.id,
        user: peer,
        ifMatch: view.revision,
        body: { comment: '合成意见' },
      }),
      await read(`/api/tenant/approval/instances/${binding.instanceId}`),
      await read(resultOf('f617c-node')),
    ];
    for (const response of responses) {
      const text = await response.text();
      expect([403, 404], text).toContain(response.status);
      for (const secret of [businessId, binding.instanceId]) expect(text).not.toContain(secret);
    }
    const after = await w.instanceOf(businessId);
    expect(after.revision).toBe(view.revision);
    expect(w.pending(after)).toEqual(w.pending(view));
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
