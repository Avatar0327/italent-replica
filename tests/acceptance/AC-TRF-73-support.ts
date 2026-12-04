import { and, employmentActivationAttempts as attempts, eq, sql, withTenant, type Db } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { expect } from 'vitest';
import { approvalWorld, type InstanceView } from './AC-APV-support.js';
import { landingState } from './AC-ORG-38-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { deniesFieldWrite, orgScope, revocable } from './support/revocable-rights.js';
import { tenantApi } from './support/tenant-api.js';

const EMP = '/api/tenant/employment';
const AT = '2026-10-10T01:00:00Z';
const DAY = '2026-10-10';

export async function operatorScene(db: Db, label: string, late = true) {
  const w = await approvalWorld(db, label);
  const { tenant } = w;
  const from = await w.org('调出部门');
  const to = await w.org('调入部门');
  const assignee = await w.person('调出负责人', from);
  const employee = await w.employee('合成调动员工');
  const hire = await w.hire(employee.id, { departmentId: from, place: '原地点' });
  const org = await w.json<{ revision: number }>(
    await w.request(w.hr.id, 'PATCH', `/api/tenant/org/organizations/${from}`, {
      ifMatch: 1,
      body: { personInChargeId: assignee.employeeId, effectiveDate: '2026-10-01' },
    }),
  );
  await w.publishedProcess({
    nodes: [
      {
        key: 'out_head',
        approver: { type: 'department', value: 'latest_record_department_head' },
        formFields: ['departmentId', 'place', 'remarks', 'effectiveDate'],
        editableFields: ['remarks'],
        editMode: 'with_approve',
      },
    ],
  });
  const planned = late ? '2026-10-05' : DAY;
  const application = await w.application(
    employee.id,
    { departmentId: to, remarks: '原备注' },
    { effectiveDate: planned },
  );
  const view = await w.submit(application);
  const [task] = w.pending(view);
  expect(task?.assigneeUserId).toBe(assignee.userId);

  const state = () => landingState(db, tenant.id, employee.id);
  if (late) {
    let revision = org.revision;
    for (const effectiveDate of ['2026-10-07', '2026-10-11']) {
      const result = await w.json<{ revision: number }>(
        await w.request(w.hr.id, 'PATCH', `/api/tenant/org/organizations/${from}`, {
          ifMatch: revision,
          body: { name: `调出部门-${effectiveDate}`, effectiveDate, addEmployment: true },
        }),
      );
      revision = result.revision;
    }
    w.setNow('2026-10-09T01:00:00Z');
    const historical = await w.business(hire.id);
    await w.json(
      await w.request(w.hr.id, 'PATCH', `${EMP}/records/${hire.id}`, {
        ifMatch: historical.revision,
        body: { fields: { place: '更正地点' } },
      }),
    );
  }
  const before = await state();
  const targetIds = before.timeline.filter(({ id }) => id !== hire.id).map(({ id }) => id);
  expect(targetIds).toHaveLength(late ? 2 : 0);
  for (const id of targetIds) {
    expect((await w.business(id)).fields).toMatchObject({ departmentId: from, place: '原地点' });
    const origins = before.origins.filter((origin) => origin.id === id);
    expect(origins.length).toBeGreaterThan(0);
    expect([...new Set(origins.map(({ kind }) => kind))]).toEqual(['copy']);
  }

  w.setNow(AT);
  const { rights, authorize } = revocable();
  const api = tenantApi(db, { authorize, clock: w.clock });
  const restrict = (
    orgIds: readonly string[],
    { writePlace = true, currentEmployment = true, includeEmployee = false } = {},
  ) => {
    // 仅在命令事务内返回收窄后的任职权限，验证入口权限不能替代重建权限。
    const scope = orgScope(tenant.id, DAY, ...orgIds);
    rights.objectScopes = {
      [MODULE_OBJECTS.employmentRecord.code]: {
        ...scope,
        terms: [
          ...(currentEmployment ? scope.terms! : [{ dimension: 'organization' as const, orgIds, personIds: [] }]),
          ...(includeEmployee ? [{ dimension: 'management' as const, orgIds: [], personIds: [employee.id] }] : []),
        ],
      },
    };
    rights.deny = writePlace ? undefined : deniesFieldWrite('place');
  };
  const approve = (body: object = {}, user = assignee.userId) =>
    api.request('POST', `/api/tenant/approval/tasks/${task!.id}/approve`, {
      ...w.as(user),
      ifMatch: view.revision,
      body,
    });
  const retry = async (revision?: number, idempotencyKey?: string) =>
    api.request('POST', `${EMP}/businesses/${application.id}/activation/retry`, {
      ...w.as(w.hr.id),
      ifMatch: revision ?? (await business()).revision,
      idempotencyKey,
      body: {},
    });
  const business = () => w.business(application.id);
  const instance = () => w.detail(view.id);
  const failures = () =>
    withTenant(db, tenant.id, (tx) =>
      tx
        .select({
          trigger: attempts.trigger,
          reason: attempts.reason,
          detail: attempts.detail,
        })
        .from(attempts)
        .where(
          and(
            eq(attempts.tenantId, tenant.id),
            eq(attempts.businessId, application.id),
            eq(attempts.outcome, 'failed'),
          ),
        )
        .orderBy(attempts.attemptNo),
    );
  const audits = () =>
    withTenant(db, tenant.id, async (tx) =>
      resultRows<{ id: string; action: string }>(
        await tx.execute(sql`SELECT object_id AS id, action FROM audit_events WHERE tenant_id=${tenant.id}
      AND action='employment.org-adjustment.rebased' ORDER BY object_id`),
      ),
    );
  const expectApproved = (result: InstanceView) => {
    expect(result).toMatchObject({
      status: 'approved',
      currentNodeKey: null,
      tasks: expect.arrayContaining([expect.objectContaining({ id: task!.id, status: 'approved' })]),
    });
  };
  const expectRebuilt = async () => {
    expect(await business()).toMatchObject({
      status: 'effective',
      record: { effectiveDate: DAY, fields: { departmentId: to, place: '更正地点' } },
    });
    expect((await w.business(targetIds[0]!)).fields).toMatchObject({ departmentId: from, place: '更正地点' });
    expect((await w.business(targetIds[1]!)).fields).toMatchObject({ departmentId: to, place: '更正地点' });
    const after = await state();
    expect(after.commands.filter(({ trigger }) => trigger === 'late-execution')).toEqual([
      { source: application.id, trigger: 'late-execution', targets: 0 },
    ]);
  };
  return {
    w,
    from,
    to,
    planned,
    application,
    task: task!,
    before,
    targetIds,
    business,
    state,
    instance,
    failures,
    audits,
    restrict,
    approve,
    retry,
    expectApproved,
    expectRebuilt,
  };
}

export function ruleFailure(code: string, trigger: 'approval' | 'retry' = 'approval') {
  return { trigger, reason: 'RULE_REJECTED', detail: { code, affected: 1 } };
}
