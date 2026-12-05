/**
 * F-617c AC-ON-BE16-09 / 10：首个生产类型“转正申请”（DEC-1096，试用结果固定取预置“正常转正”）。
 * 全程走原任务池 / 方案 / 计划 / 融入办理 HTTP；发起、拒绝、回滚都按业务表行数核对（零写入）。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { useSubjectMapping } from './support/f048.js';
import { base } from './support/integration-plans-world.js';
import { regularizationWorld } from './support/integration-regularization-world.js';

const database = useTestDb();
const mapSubjects = useSubjectMapping();
const world = (label: string) => regularizationWorld(database().db, label);
const reasonOf = async (response: Response) =>
  ((await response.json()) as { error?: { details?: { reason?: string } } }).error?.details?.reason;

describe('AC-ON-BE16-09 配置：只开放已登记的转正申请', () => {
  it('转正申请可配置；未登记类型、类别不符、外租户引用都被拒', async () => {
    const w = await world('config');
    const other = await world('config-other');
    const ok = await w.post(`${base}/task-pool`, w.poolBody({ type: 'process', approvalType: 'regularization' }));
    expect(ok.status, await ok.clone().text()).toBe(201);
    for (const action of [
      { type: 'process', approvalType: 'transfer' },
      { type: 'process', approvalType: 'no_such_type' },
      { type: 'process', approvalType: 'probation_assessment' },
    ]) {
      const rejected = await w.post(`${base}/task-pool`, w.poolBody(action));
      expect(rejected.status, JSON.stringify(action)).toBe(400);
    }
    const mixedCategory = await w.post(
      `${base}/task-pool`,
      w.poolBody({ type: 'process', approvalType: 'regularization' }, 'probation_assessment'),
    );
    expect(mixedCategory.status).toBe(400);
    const foreign = await other.created(
      `${base}/task-pool`,
      other.poolBody({ type: 'process', approvalType: 'regularization' }),
    );
    const attach = await w.post(`${base}/schemes`, w.schemeBody(foreign.id));
    expect([400, 404]).toContain(attach.status);
  });
});

describe('AC-ON-BE16-09 发起：同一套对象、同一条绑定', () => {
  it('首发创建转正申请并提交审批；同键重放、并发、过期 revision 都不多写', async () => {
    const w = await world('launch');
    const { plan, task } = await w.startPlan();
    const before = await w.counts();
    const stale = await w.launch(task.id, task.revision + 5, 'f617c-stale');
    expect(stale.status).toBe(409);
    expect(await w.counts()).toEqual(before);

    const launched = await w.launch(task.id, task.revision, 'f617c-launch');
    expect(launched.status, await launched.clone().text()).toBe(200);
    const receipt = (await launched.json()) as { status: string; revision: number };
    expect(receipt).toMatchObject({ status: 'processing', revision: task.revision + 1 });
    const replay = await w.launch(task.id, task.revision, 'f617c-launch');
    expect(await replay.json()).toEqual(receipt);

    const [binding] = await w.bindings();
    expect(await w.bindings()).toHaveLength(1);
    expect(binding).toMatchObject({ launchNo: 1, revision: null, result: null });
    expect(await w.counts()).toMatchObject({ results: 1, instances: 1, bindings: 1 });
    expect(await w.business(binding!.businessId)).toMatchObject({ status: 'in_review' });
    expect(await w.resultCodes(binding!.businessId)).toEqual(['normal']);
    expect(await w.instanceOf(binding!.businessId)).toMatchObject({ id: binding!.instanceId, status: 'running' });
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision + 1 });
  });

  it('同一任务并发发起只产生一套对象与一条绑定', async () => {
    const w = await world('concurrent');
    const { task } = await w.startPlan();
    const responses = await Promise.all(
      ['f617c-race-a', 'f617c-race-b'].map((commandId) => w.launch(task.id, task.revision, commandId)),
    );
    for (const response of responses) expect([200, 409]).toContain(response.status);
    expect(responses.some((response) => response.status === 200)).toBe(true);
    expect(await w.bindings()).toHaveLength(1);
    expect(await w.counts()).toMatchObject({ results: 1, instances: 1, bindings: 1 });
  });

  it('试用结果字典项“正常转正”停用：409 并整笔回滚，任务仍待办', async () => {
    const w = await world('disabled-normal');
    const { plan, task } = await w.startPlan();
    await w.setDictionaryEnabled('normal', false);
    const before = await w.counts();
    const blocked = await w.launch(task.id, task.revision, 'f617c-disabled');
    expect(blocked.status, await blocked.clone().text()).toBe(409);
    expect(await reasonOf(blocked)).toBe('INTEGRATION_PROCESS_RESULT_UNAVAILABLE');
    expect(await w.counts()).toEqual(before);
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision });
    await w.setDictionaryEnabled('normal', true);
    const retried = await w.launch(task.id, task.revision, 'f617c-disabled-retry');
    expect(retried.status, await retried.clone().text()).toBe(200);
  });

  it('按类型匹配审批流程：没有可用流程时报错，不留业务单', async () => {
    const w = await world('no-process');
    const { task } = await w.startPlan();
    await w.rows(sql`UPDATE approval_processes SET status='discarded'
      WHERE tenant_id=${w.tenant.id} AND approval_type='regularization'`);
    const before = await w.counts();
    const blocked = await w.launch(task.id, task.revision, 'f617c-no-process');
    expect(blocked.status).toBeGreaterThanOrEqual(400);
    expect(blocked.status).toBeLessThan(500);
    expect(await w.counts()).toEqual(before);
  });
});

describe('AC-ON-BE16-09 即时批准：提交事务内已通过也能完成绑定并由生产消费者结算（P2-4）', () => {
  it('流程只含部门负责人节点并命中多主体回避自动跳过：首发 200，实例 approved，回执消费后任务完成', async () => {
    const w = await world('immediate');
    mapSubjects(() => [w.head.employeeId]);
    const { plan, task } = await w.startPlan();
    await w.immediateProcess();
    const launched = await w.launch(task.id, task.revision, 'f617c-immediate');
    expect(launched.status, await launched.clone().text()).toBe(200);
    const [binding] = await w.bindings();
    expect(await w.instanceOf(binding!.businessId)).toMatchObject({ id: binding!.instanceId, status: 'approved' });
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open' });
    await w.schedule();
    expect(await w.bindings()).toEqual([expect.objectContaining({ result: 'completed' })]);
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'completed' });
    expect(w.errors).toEqual([]);
  });
});

describe('AC-ON-BE16-09 配置发布态：候选、新建、改配、挂接共用同租户检查（P2-5）', () => {
  const processTypes = async (w: Awaited<ReturnType<typeof world>>) =>
    (
      await w.json<{ processTypes: { code: string }[] }>(
        await w.request(w.hr.id, 'GET', `${base}/task-pool/categories`),
      )
    ).processTypes.map((item) => item.code);
  const discardProcess = (w: Awaited<ReturnType<typeof world>>) =>
    w.rows(sql`UPDATE approval_processes SET status='discarded'
      WHERE tenant_id=${w.tenant.id} AND approval_type='regularization'`);

  it('候选只在有已发布流程时给出转正申请；未知类型返回 APPROVAL_TYPE_UNKNOWN', async () => {
    const w = await world('choices');
    expect(await processTypes(w)).toEqual(['regularization']);
    const unknown = await w.post(`${base}/task-pool`, w.poolBody({ type: 'process', approvalType: 'no_such_type' }));
    expect(unknown.status).toBe(400);
    expect(await reasonOf(unknown)).toBe('APPROVAL_TYPE_UNKNOWN');
    await discardProcess(w);
    expect(await processTypes(w)).toEqual([]);
  });

  it('流程不可用后：新建、改配（动作或只改类别）、重新启用与方案挂接都返回 INTEGRATION_PROCESS_UNAVAILABLE', async () => {
    const w = await world('config-unavailable');
    const draft = await w.created(`${base}/task-pool`, w.poolBody({ type: 'process', approvalType: 'regularization' }));
    await discardProcess(w);
    const created = await w.post(`${base}/task-pool`, w.poolBody({ type: 'process', approvalType: 'regularization' }));
    expect(created.status).toBe(400);
    expect(await reasonOf(created)).toBe('INTEGRATION_PROCESS_UNAVAILABLE');
    const attach = await w.post(`${base}/schemes`, w.schemeBody(draft.id));
    expect(attach.status).toBe(400);
    expect(await reasonOf(attach)).toBe('INTEGRATION_PROCESS_UNAVAILABLE');
    const patch = (id: string, revision: number, body: unknown) =>
      w.request(w.hr.id, 'PATCH', `${base}/task-pool/${id}`, { ifMatch: revision, body });
    const reconfigured = await patch(draft.id, draft.revision, {
      action: { type: 'process', approvalType: 'regularization' },
    });
    expect(reconfigured.status).toBe(400);
    expect(await reasonOf(reconfigured)).toBe('INTEGRATION_PROCESS_UNAVAILABLE');
    const recategorized = await patch(draft.id, draft.revision, { category: 'administrative' });
    expect(recategorized.status, '工作融入 → 行政事项也是新配置').toBe(400);
    expect(await reasonOf(recategorized)).toBe('INTEGRATION_PROCESS_UNAVAILABLE');
  });

  it('已有条目仍可读取与停用；停用后重新启用按发布态重验', async () => {
    const w = await world('config-existing');
    const entry = await w.created(`${base}/task-pool`, w.poolBody({ type: 'process', approvalType: 'regularization' }));
    await discardProcess(w);
    const read = await w.request(w.hr.id, 'GET', `${base}/task-pool/${entry.id}`);
    expect(read.status, await read.clone().text()).toBe(200);
    const patch = (revision: number, body: unknown) =>
      w.request(w.hr.id, 'PATCH', `${base}/task-pool/${entry.id}`, { ifMatch: revision, body });
    const off = await patch(entry.revision, { enabled: false });
    expect(off.status, await off.clone().text()).toBe(200);
    const next = ((await off.json()) as { revision: number }).revision;
    const on = await patch(next, { enabled: true });
    expect(on.status).toBe(400);
    expect(await reasonOf(on)).toBe('INTEGRATION_PROCESS_UNAVAILABLE');
  });
});

describe('AC-ON-BE16-10 越权：每一种缺失都不产生任何写入', () => {
  it('缺业务新增权 / 缺按钮 / 非办理人 / 外租户用户，均拒绝且零写入', async () => {
    const w = await world('overreach');
    const other = await world('overreach-other');
    const { plan, task } = await w.startPlan();
    const before = await w.counts();
    const denials = [
      w.launchWith(
        w.restricted((r) => r.action === 'object.create' && r.resource === 'TenantBase.EmploymentRecord'),
        task.id,
        task.revision,
      ),
      w.launchWith(
        w.restricted((r) => r.resource.includes('Employment.Create')),
        task.id,
        task.revision,
      ),
      w.launchWith(
        w.restricted((r) => r.resource.includes('Employment.Submit')),
        task.id,
        task.revision,
      ),
      w.launch(task.id, task.revision, 'f617c-not-assignee', w.exceptionAdmin),
      w.launch(task.id, task.revision, 'f617c-foreign-user', other.hr.id),
    ];
    for (const response of await Promise.all(denials)) {
      expect(response.status, await response.clone().text()).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
    }
    expect(await w.counts()).toEqual(before);
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision });
  });

  it('已发起后收回业务新增权：同键重放被拒，不泄露回执也不新增对象', async () => {
    const w = await world('replay-revoked');
    const { task } = await w.startPlan();
    const launched = await w.launch(task.id, task.revision, 'f617c-replay-revoked');
    expect(launched.status, await launched.clone().text()).toBe(200);
    const after = await w.counts();
    const replay = await w.launchWith(
      w.restricted((r) => r.action === 'object.create' && r.resource === 'TenantBase.EmploymentRecord'),
      task.id,
      task.revision,
      w.hr.id,
      'f617c-replay-revoked',
    );
    expect(replay.status).toBe(403);
    expect(await reasonOf(replay)).not.toBe('INTEGRATION_PROCESS_UNAVAILABLE');
    expect(await w.counts()).toEqual(after);
  });
});
