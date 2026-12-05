/**
 * F-617c 首个生产类型（转正申请 regularization）验收夹具：全程走 HTTP——任务池、方案、计划、融入办理、真实审批、
 * 原转正业务入口；回执由生产调度器消费，不使用任何内部受信测试适配器。
 */
import { sql, withTenant, type Db } from '@italent/db';
import { expect } from 'vitest';
import { startEmploymentActivationScheduler } from '../../../apps/api/src/modules/employment/activation-scheduler.js';
import type { Authorizer } from '../../../apps/api/src/authorization.js';
import { assessmentWorld } from '../AC-PB-BE15b1-support.js';
import { base, day } from './integration-plans-world.js';
import { allowAll, tenantApi } from './tenant-api.js';
import { uniqueSuffix } from './unique.js';

export const EMPLOYMENT = '/api/tenant/employment';
export const ONBOARDING = '/api/tenant/onboarding';

export async function regularizationWorld(db: Db, label: string) {
  const w = await assessmentWorld(db, `f617c-${label}`);
  const staff = await w.probationer('融入转正员工', { endDate: '2026-11-30' });
  const tenantId = w.tenant.id;
  const rows = async <T>(query: ReturnType<typeof sql>) => {
    const result = await withTenant(db, tenantId, (tx) => tx.execute(query));
    return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
  };
  const post = (path: string, body: unknown, ifMatch: number | string = 0, commandId?: string, user = w.hr.id) =>
    w.request(user, 'POST', path, { ifMatch, body, ...(commandId ? { idempotencyKey: commandId } : {}) });
  const created = async (path: string, body: unknown) => {
    const response = await post(path, body);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as { id: string; revision: number };
  };
  const poolBody = (action: Record<string, unknown>, category = 'work_integration') => ({
    code: `ZZ_F617C_${uniqueSuffix()}`,
    name: '融入转正申请',
    category,
    action,
  });
  const schemeBody = (poolTaskId: string, orgIds: string[] = [w.department], assignee = w.hr.id) => ({
    name: { 'zh-CN': `融入转正方案${uniqueSuffix()}` },
    orgIds,
    stages: [
      {
        name: '转正',
        start: day(1),
        due: day(90),
        tasks: [
          {
            poolTaskId,
            start: day(1),
            due: day(90),
            assignee: { type: 'member', id: assignee },
            employeeVisible: true,
            reminder: { mode: 'inherit' },
          },
        ],
      },
    ],
  });
  const cycleId = async () =>
    (
      await rows<{ id: string }>(
        sql`SELECT id::text FROM employment_cycles
          WHERE tenant_id=${tenantId} AND employee_id=${staff.employeeId}::uuid`,
      )
    )[0]!.id;
  const readTask = async (planId: string) =>
    (
      await rows<{ id: string; status: string; revision: number }>(
        sql`SELECT id::text, status, revision FROM onboarding_integration_tasks
          WHERE tenant_id=${tenantId} AND plan_id=${planId}::uuid`,
      )
    )[0]!;
  /** 配置转正申请任务 → 建方案 → 为试用员工起计划；返回融入任务（待发起）。 */
  const startPlan = async (assignee = w.hr.id) => {
    const pool = await created(`${base}/task-pool`, poolBody({ type: 'process', approvalType: 'regularization' }));
    await created(`${base}/schemes`, schemeBody(pool.id, [w.department], assignee));
    const plan = await created(`${base}/plans`, { staffId: await cycleId() });
    return { plan, task: await readTask(plan.id) };
  };
  const completePath = (taskId: string) => `${ONBOARDING}/my/integration/tasks/${taskId}/complete`;
  const launch = (taskId: string, revision: number, commandId: string, user = w.hr.id) =>
    post(completePath(taskId), { values: {} }, revision, commandId, user);

  /** 与融入办理相关各表的行数：用来断言“整笔回滚、零写入”。 */
  const counts = async () =>
    (
      await rows<Record<string, number>>(sql`SELECT
      (SELECT count(*)::int FROM employment_regularization_results WHERE tenant_id=${tenantId}) AS results,
      (SELECT count(*)::int FROM approval_instances WHERE tenant_id=${tenantId}) AS instances,
      (SELECT count(*)::int FROM onboarding_integration_process_bindings WHERE tenant_id=${tenantId}) AS bindings,
      (SELECT count(*)::int FROM approval_outbox WHERE tenant_id=${tenantId}) AS outbox,
      (SELECT count(*)::int FROM command_ledger WHERE tenant_id=${tenantId}) AS ledger`)
    )[0]!;
  const bindings = () =>
    rows<{ launchNo: number; businessId: string; instanceId: string; revision: number | null; result: string | null }>(
      sql`SELECT launch_no AS "launchNo", business_id::text AS "businessId", approval_instance_id::text AS "instanceId",
        approval_receipt_revision AS revision, approval_receipt_result AS result
        FROM onboarding_integration_process_bindings WHERE tenant_id=${tenantId} ORDER BY launch_no`,
    );
  const business = async (id: string) =>
    w.json<{ id: string; status: string; revision: number }>(
      await w.request(w.hr.id, 'GET', `${EMPLOYMENT}/businesses/${id}`),
    );
  const resultCodes = async (businessId: string) =>
    (
      await rows<{ code: string }>(sql`SELECT result_code AS code FROM employment_regularization_results
        WHERE tenant_id=${tenantId} AND business_id=${businessId}::uuid ORDER BY version_no`)
    ).map((row) => row.code);
  /** 仍在待办的办理人数；`except` 为实际办理人——完成时按设计保留其关系以便重读回执。 */
  const todoCount = async (taskId: string, except?: string) =>
    (
      await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM onboarding_integration_assignees
        WHERE tenant_id=${tenantId} AND task_id=${taskId}::uuid AND active
        AND (${except ?? null}::uuid IS NULL OR user_id <> ${except ?? null}::uuid)`)
    )[0]!.n;
  const businessAction = (id: string, action: 'submit' | 'withdraw' | 'revoke', revision: number, user = w.hr.id) =>
    w.request(user, 'POST', `${EMPLOYMENT}/businesses/${id}/${action}`, { ifMatch: revision, body: {} });
  const patchResult = (id: string, revision: number, code: string, user = w.hr.id) =>
    w.request(user, 'PATCH', `${EMPLOYMENT}/businesses/${id}`, { ifMatch: revision, body: { probationResult: code } });
  const dictionary = async (code: string) => {
    const list = await w.json<{ items: { id: string; code: string; revision: number }[] }>(
      await w.request(w.hr.id, 'GET', `${EMPLOYMENT}/probation-results`),
    );
    return list.items.find((item) => item.code === code)!;
  };
  const setDictionaryEnabled = async (code: string, enabled: boolean) => {
    const item = await dictionary(code);
    const response = await w.request(w.hr.id, 'PUT', `${EMPLOYMENT}/probation-results/${item.id}`, {
      ifMatch: item.revision,
      body: { enabled },
    });
    expect(response.status, await response.clone().text()).toBe(200);
  };

  const errors: unknown[] = [];
  /** 生产回执调度：连跑两轮，覆盖“一轮消费、一轮空转 / 重复”。 */
  const schedule = async (authorize: Authorizer = allowAll) => {
    for (let round = 0; round < 2; round++)
      await startEmploymentActivationScheduler(db, {
        clock: w.clock,
        integrationAuthorize: authorize,
        onError: (error) => errors.push(error),
      }).stop();
  };
  const restricted = (denied: (request: { action: string; resource: string }) => boolean) =>
    tenantApi(db, {
      clock: w.clock,
      authorize: (request) => !denied({ action: request.action, resource: request.resource ?? '' }),
    });
  /** 以受限授权器发起办理（模拟办理时缺业务授权或字段权）。 */
  const launchWith = (
    api: ReturnType<typeof restricted>,
    taskId: string,
    revision: number,
    user = w.hr.id,
    commandId?: string,
  ) =>
    api.request('POST', completePath(taskId), {
      tenant: tenantId,
      user,
      ifMatch: revision,
      body: { values: {} },
      ...(commandId ? { idempotencyKey: commandId } : {}),
    });

  return {
    ...w,
    staff,
    rows,
    post,
    created,
    poolBody,
    schemeBody,
    startPlan,
    readTask,
    completePath,
    launch,
    counts,
    bindings,
    business,
    resultCodes,
    todoCount,
    businessAction,
    patchResult,
    setDictionaryEnabled,
    schedule,
    errors,
    restricted,
    launchWith,
  };
}

export type RegularizationWorld = Awaited<ReturnType<typeof regularizationWorld>>;
