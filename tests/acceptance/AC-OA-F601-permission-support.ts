import { bootstrapTenantAdmin, runEmploymentActivations } from '@italent/api';
import { type Db, sql, withTenant } from '@italent/db';
import { APPROVAL_INSTANCE_OBJECT, CONTRACT_OBJECT, MODULE_OBJECTS } from '@italent/domain';
import { expect } from 'vitest';
import { EMPLOYMENT_OBJECT } from '../../apps/api/src/modules/employment/context.js';
import { findCurrentRecord } from '../../apps/api/src/modules/employment/read-model.js';
import { runOrgAdjustmentTenant } from '../../apps/api/src/modules/org-adjustment/execution-runner.js';
import { createPermissionAuthorizer } from '../../apps/api/src/modules/permission/authorizer.js';
import { withLoginEmail } from './AC-EMP-support.js';
import { FORM_ID, TRANSFER_TYPE } from './AC-OA-11cb-support.js';
import { OA_CONDITIONS, oaNodes } from './AC-OA-approval-support.js';
import { E } from './AC-OA-exec-support.js';
import { BASE, MAIN, ORG } from './AC-OA-head-support.js';
import { approvalWorld } from './AC-APV-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import {
  BASE as PERMISSION,
  type PermissionWorld,
  createProfile,
  grant,
  makeGrantable,
  setObjectPermission,
} from './AC-PRM-support.js';
import { HR } from './support/f061.js';
import { cmd, type RequestOptions, tenantApi } from './support/tenant-api.js';

export const EMP = '/api/tenant/employment';
export const DUE = `${E}T12:00:00Z`;
const BEFORE = '2026-10-01T12:00:00Z';
const RETRY = 'Employment.RetryActivation';
const OBJECTS = [
  MAIN,
  MODULE_OBJECTS.orgAdjustmentDetail.code,
  ORG,
  EMPLOYMENT_OBJECT,
  MODULE_OBJECTS.employee.code,
  APPROVAL_INSTANCE_OBJECT,
  CONTRACT_OBJECT,
];

export async function json<T = unknown>(res: Response, status = 200): Promise<T> {
  expect(res.status, await res.clone().text()).toBe(status);
  return (await res.json()) as T;
}

export async function realSameDayWorld(db: Db, label: string, future = false) {
  // 仅用公共审批夹具造人、组织和流程。被测申请、审批、读和重试均使用真实授权装配。
  const seed = await approvalWorld(db, label);
  const { tenant, clock } = seed;
  const subject = await seed.org('合成审批主体');
  const a = await seed.org('合成来源部门');
  const b = await seed.org('合成目标部门');
  const approvers = [await seed.person('合成审批甲', subject), await seed.person('合成审批乙', subject)];
  await seed.setOrgRoles(subject, { hrbp: approvers[0]!.employeeId, head: approvers[1]!.employeeId });
  await seed.publishedProcess({
    approvalType: 'org_adjustment',
    conditions: OA_CONDITIONS,
    nodes: oaNodes(),
  });
  seed.setNow(future ? BEFORE : DUE);
  const api = tenantApi(db, { authorize: createPermissionAuthorizer(db, undefined, clock), clock });
  const admin = seed.hr;
  const adminRecord = await bootstrapTenantAdmin(db, { tenantId: tenant.id, userId: admin.id }, cmd());
  const permission: PermissionWorld = {
    db,
    tenant,
    admin,
    adminRecord,
    api,
    asAdmin: { user: admin.id, tenant: tenant.id },
  };
  const applicant = await seed.member('合成申请人');
  const unprivileged = await seed.member('合成无重试按钮用户');
  const profile = await createProfile(permission, 'f601-active');
  const withoutRetry = await createProfile(permission, 'f601-no-retry');

  const writeObject = async (
    objectCode: string,
    options: { manager?: boolean; retry?: boolean; reduced?: boolean } = {},
  ) => {
    const object = HR.objects.find((entry) => entry.objectCode === objectCode);
    expect(object, objectCode).toBeDefined();
    const { dataOperations, fields, buttons } = object!;
    const denied = new Set(['directManagerId', 'transferItems.directManagerId']);
    await json(
      await setObjectPermission(
        permission,
        options.reduced ? withoutRetry : profile,
        {
          dataOperations,
          fields: fields.map((field) =>
            options.manager === false && denied.has(field.fieldCode) ? { ...field, edit: false } : field,
          ),
          buttons: buttons.filter((button) => options.retry !== false || button.buttonCode !== RETRY),
        },
        objectCode,
      ),
    );
  };
  for (const objectCode of OBJECTS) await writeObject(objectCode);
  await writeObject(EMPLOYMENT_OBJECT, { retry: false, reduced: true });
  await makeGrantable(permission, [profile.id, withoutRetry.id]);
  for (const user of [applicant, ...approvers.map((person) => person.userId)])
    await json(await grant(permission, user, profile.id), 201);
  await json(await grant(permission, unprivileged, withoutRetry.id), 201);

  const scopeRevisions = new Map<string, number>();
  const setScope = async (user: string, orgIds: readonly string[]) => {
    const value = await json<{ revision: number }>(
      await api.request('PUT', `${PERMISSION}/scopes/${user}/TenantBase`, {
        ...permission.asAdmin,
        ifMatch: scopeRevisions.get(user) ?? 0,
        body: { kind: 'org_range', orgRanges: orgIds.map((orgId) => ({ orgId, includeDescendants: true })) },
      }),
    );
    scopeRevisions.set(user, value.revision);
  };
  for (const user of [applicant, unprivileged, ...approvers.map((person) => person.userId)])
    await setScope(user, [subject, a, b]);
  if (future) {
    // 未来入职今天尚无部门归属，单独授权任职及其合同对象。其余业务范围仍按管理单元。
    for (const objectCode of [EMPLOYMENT_OBJECT, CONTRACT_OBJECT]) {
      await json(
        await api.request('PUT', `${PERMISSION}/profiles/${profile.id}/data-scopes/TenantBase`, {
          ...permission.asAdmin,
          ifMatch: 0,
          body: { targetKind: 'entity', targetCode: objectCode, seeAll: true },
        }),
      );
    }
  }

  const call = (method: string, path: string, options: RequestOptions = {}, user = applicant) =>
    api.request(method, path, { tenant: tenant.id, ...options, user });
  const read = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, tenant.id, fn);
  const fixturePost = (path: string, body: object, ifMatch = 0) =>
    seed.request(seed.hr.id, 'POST', path, { body, ifMatch });
  const hire = async (departmentId: string, sameDay: boolean, directManagerId?: string) => {
    const employee = await seed.employee('合成员工');
    if (!sameDay) {
      const created = await seed.hire(employee.id, { departmentId, ...(directManagerId ? { directManagerId } : {}) });
      return { employeeId: employee.id, businessId: created.id };
    }
    const created = await json<{ id: string }>(
      await fixturePost(
        `${EMP}/employees/${employee.id}/businesses`,
        withLoginEmail(employee.id, {
          kind: 'hire',
          mode: 'direct',
          effectiveDate: E,
          fields: { departmentId, employType: 'internal', ...(directManagerId ? { directManagerId } : {}) },
        }),
        employee.revision,
      ),
      201,
    );
    return { employeeId: employee.id, businessId: created.id };
  };

  const create = () =>
    call('POST', BASE, {
      ifMatch: 0,
      body: {
        subject: '合成同日组织调整',
        effectiveDate: E,
        approvalSubjectOrgId: subject,
        adjustmentRange: [a, b],
      },
    }).then((res) => json<{ id: string; revision: number }>(res, 201));
  const add = (id: string, revision: number, employeeId: string, more: Record<string, unknown> = {}) =>
    call('POST', `${BASE}/${id}/transfer-items`, {
      ifMatch: revision,
      body: {
        employeeId,
        department: { orgId: b },
        transferTypeCode: TRANSFER_TYPE,
        formId: FORM_ID,
        ...more,
      },
    });
  const submit = (id: string, revision: number) =>
    call('POST', `${BASE}/${id}/submit`, { ifMatch: revision, body: {} });
  const approve = async (id: string, revision: number) => {
    await json(await submit(id, revision));
    for (const actor of approvers) {
      const [task] = await read(async (tx) =>
        resultRows<{ id: string; revision: number }>(
          await tx.execute(sql`SELECT t.id, i.revision FROM approval_tasks t JOIN approval_instances i
          ON i.tenant_id=t.tenant_id AND i.id=t.instance_id
          WHERE i.business_id=${id} AND t.status='pending' AND t.assignee_user_id=${actor.userId}`),
        ),
      );
      expect(task).toBeDefined();
      await json(
        await call(
          'POST',
          `/api/tenant/approval/tasks/${task!.id}/approve`,
          { body: { comment: '合成审批' }, ifMatch: task!.revision },
          actor.userId,
        ),
      );
    }
  };
  const approved = async (employeeId: string, more: Record<string, unknown> = {}) => {
    const view = await create();
    const result = await json<{ revision: number; items: { id: string }[] }>(
      await add(view.id, view.revision, employeeId, more),
      201,
    );
    await approve(view.id, result.revision);
    return { id: view.id, itemId: result.items[0]!.id };
  };
  const run = () => runOrgAdjustmentTenant(db, tenant, clock);
  const schedule = () => runEmploymentActivations(db, cmd(), { tenantId: tenant.id }, { clock });
  const record = (employeeId: string) => read((tx) => findCurrentRecord(tx, tenant.id, employeeId, E));

  function results(adjustmentId: string) {
    return read(async (tx) =>
      resultRows(
        await tx.execute(sql`SELECT id, execution_result,
      execution_reason, in_place_business_id, linkage_version_id FROM org_adjustment_transfer_items
      WHERE adjustment_id=${adjustmentId} ORDER BY seq`),
      ),
    );
  }

  return {
    db,
    tenant,
    permission,
    seed,
    subject,
    a,
    b,
    applicant,
    unprivileged,
    setScope,
    writeObject,
    call,
    read,
    fixturePost,
    hire,
    create,
    add,
    submit,
    approve,
    approved,
    run,
    schedule,
    record,
    results,
  };
}
export type RealSameDayWorld = Awaited<ReturnType<typeof realSameDayWorld>>;

/** 用库内完整版本、计划、执行及业务值作前后对照。角色变动本身不改变这些业务行。 */
export function effectRows(w: RealSameDayWorld, employeeIds: readonly string[]) {
  const ids = sql`${`{${employeeIds.join(',')}}`}::uuid[]`;
  return w.read(
    async (tx) =>
      resultRows(
        await tx.execute(sql`SELECT
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM employment_payload_versions p
      WHERE p.employee_id=ANY(${ids})) AS payloads,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM employment_records r
      WHERE r.employee_id=ANY(${ids})) AS records,
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.record_id) FROM employment_timeline t
      WHERE t.employee_id=ANY(${ids})) AS timeline,
    (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.id) FROM employment_business_objects b
      WHERE b.employee_id=ANY(${ids})) AS businesses,
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM transfer_linkage_versions p
      WHERE p.employee_id=ANY(${ids})) AS plans,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.business_id) FROM transfer_linkage_runs r
      WHERE r.employee_id=ANY(${ids})) AS runs,
    (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM transfer_linkage_items i
      WHERE i.employee_id=ANY(${ids})) AS items,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.business_id, a.attempt_no) FROM employment_activation_attempts a
      WHERE a.employee_id=ANY(${ids})) AS attempts,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM employment_outbox e
      WHERE e.employee_id=ANY(${ids})) AS events,
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM contract_records c
      WHERE c.employee_id=ANY(${ids})) AS contracts,
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM contract_changes c
      WHERE c.employee_id=ANY(${ids})) AS contract_changes`),
      )[0],
  );
}
