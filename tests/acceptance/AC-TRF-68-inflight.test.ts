/**
 * AC-TRF-68（F-036 S5′，DEC-269 / DEC-943 U1）：迟到调动落地时，在途申请（草稿 / 审批中 / 已通过 / 已驳回）
 * 作为向后更新的候选，部门等于 L 变动前值的被替换成 L 的值；审批实例上的审批人不变。
 */
import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { activationWorld, type ActivationWorld } from './AC-TRF-activation-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { lateEvents } from './AC-TRF-67-support.js';

const database = useTestDb();
type State = 'draft' | 'in_review' | 'approved' | 'rejected';

async function transition(w: ActivationWorld, id: string, action: 'reject') {
  const service = await import('../../apps/api/src/modules/employment/transitions.js');
  const current = await w.business(id);
  const result = await service.runEmploymentTransition(
    w.db,
    {
      tenantId: w.session.tenant.id,
      userId: w.session.user.id,
      timezone: w.session.tenant.timezone,
      now: new Date('2026-10-02T01:00:00Z'),
      commandId: randomUUID(),
      expectedRevision: current.revision,
    },
    { id, action },
  );
  expect(result.status).toBe(200);
}

/** 审批实例上的办理人与任务状态：向后更新只改申请载荷，不得重新匹配审批人（DEC-057）。 */
const approversOf = (w: ActivationWorld, businessId: string) =>
  withTenant(w.db, w.session.tenant.id, async (tx) =>
    resultRows<{ node: string; assignee: string; status: string }>(
      await tx.execute(sql`SELECT t.node_key AS node, t.assignee_user_id AS assignee, t.status
        FROM approval_tasks t JOIN approval_instances i ON i.tenant_id=t.tenant_id AND i.id=t.instance_id
        WHERE t.tenant_id=${w.session.tenant.id} AND i.business_id=${businessId} ORDER BY t.created_at, t.id`),
    ),
  );

async function inflight(w: ActivationWorld, employeeId: string, state: State, fields: Record<string, unknown>) {
  if (state === 'draft') {
    const employee = await w.session.getEmployee(employeeId);
    return w.session.business(
      employeeId,
      { kind: 'transfer', mode: 'application', effectiveDate: '2026-10-08', fields },
      employee.revision,
    );
  }
  const submitted = await w.apply(employeeId, '2026-10-08', fields);
  if (state === 'approved') return w.approve(submitted, '2026-10-02T01:00:00Z');
  if (state === 'rejected') await transition(w, submitted.id, 'reject');
  return submitted;
}

it.each(['draft', 'in_review', 'approved', 'rejected'] as const)(
  'AC-TRF-68 区间内的在途申请（%s）：部门等于变动前值被替换成 L 的值，其他字段与状态不动',
  async (state) => {
    const w = await activationWorld(database().db, `f036-s5p-68-${state}`);
    const { employee } = await w.hired();
    const late = await w.session.business(
      employee.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { departmentId: w.to.id } },
      (await w.session.getEmployee(employee.id)).revision,
    );
    const application = await inflight(w, employee.id, state, { departmentId: w.from.id, place: '申请地点' });
    const beforeLanding = await w.business(application.id);
    expect(beforeLanding).toMatchObject({ status: state, fields: { departmentId: w.from.id } });
    const approvers = await approversOf(w, application.id);
    if (state === 'in_review') expect(approvers.length).toBeGreaterThan(0);

    expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ failed: [], errors: [] });
    // 已通过的申请计划日 10-08 已到期，同一轮里按替换后的部门接着生效；其余状态保持原样。
    expect(await w.business(application.id)).toMatchObject({
      status: state === 'approved' ? 'effective' : state,
      fields: { departmentId: w.to.id, place: '申请地点' },
    });
    expect(await approversOf(w, application.id)).toEqual(approvers);
    const audits = await lateEvents(w.db, w.session.tenant.id, 'employment.forward-update');
    expect(audits.map(({ objectId }) => objectId)).toEqual([application.id]);
    expect(audits[0]!.payload.meta).toMatchObject({
      trigger: 'late-execution',
      sourceBusinessId: late.id,
      plannedEffectiveDate: '2026-10-05',
      actualEffectiveDate: '2026-10-10',
    });
  },
);
