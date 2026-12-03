import { bootstrapTenantAdmin } from '@italent/api';
import { type Db, eq, orgAdjustmentPositionItems, sql, withTenant } from '@italent/db';
import { APPROVAL_INSTANCE_OBJECT, MODULE_OBJECTS } from '@italent/domain';
import { expect } from 'vitest';
import { EMPLOYMENT_OBJECT } from '../../apps/api/src/modules/employment/context.js';
import { createPermissionAuthorizer } from '../../apps/api/src/modules/permission/authorizer.js';
import { OA_CONDITIONS, oaNodes } from './AC-OA-approval-support.js';
import { E } from './AC-OA-exec-support.js';
import { BASE, MAIN, ORG } from './AC-OA-head-support.js';
import { approvalWorld, type Person } from './AC-APV-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import {
  BASE as PERMISSION,
  createProfile,
  grant,
  makeGrantable,
  setObjectPermission,
  type MyObjectPermission,
  type PermissionWorld,
} from './AC-PRM-support.js';
import { HR } from './support/f061.js';
import { cmd, tenantApi, type RequestOptions } from './support/tenant-api.js';

export const POSITION = MODULE_OBJECTS.jobPosition.code;

export async function realPositionWorld(db: Db, label: string, approval = false) {
  // 公共夹具仅造主数据。组织调整、审批动作和字段撤权均通过真实授权的 HTTP 接口。
  const seed = await approvalWorld(db, label);
  const { tenant, hr: admin, clock, json } = seed;
  const subject = await seed.org('合成审批主体');
  const a = await seed.org('合成来源部门');
  const b = await seed.org('合成目标部门');
  const applicant = await seed.member('合成申请人');
  const approvers = approval
    ? [await seed.person('合成审批甲', subject), await seed.person('合成审批乙', subject)]
    : [];
  if (approval) {
    const [hrbp, head] = approvers;
    await seed.setOrgRoles(subject, { hrbp: hrbp!.employeeId, head: head!.employeeId });
    const editableFields = ['transferItems.positionId'];
    await seed.publishedProcess({
      approvalType: 'org_adjustment',
      conditions: OA_CONDITIONS,
      nodes: oaNodes([{ editableFields }, { editableFields, editMode: 'separate' }]),
    });
  }

  const api = tenantApi(db, { authorize: createPermissionAuthorizer(db, undefined, clock), clock });
  const asAdmin = { user: admin.id, tenant: tenant.id };
  const adminRecord = await bootstrapTenantAdmin(db, { tenantId: tenant.id, userId: admin.id }, cmd());
  const permission: PermissionWorld = { db, tenant, admin, adminRecord, api, asAdmin };
  const profile = await createProfile(permission, 'oa-position-operator');
  const writeObject = async (objectCode: string, revoke?: { fieldCode: string; view: boolean }) => {
    const object = HR.objects.find((entry) => entry.objectCode === objectCode);
    expect(object, objectCode).toBeDefined();
    const { dataOperations, fields, buttons } = object!;
    if (revoke) expect(fields).toContainEqual({ fieldCode: revoke.fieldCode, view: true, edit: true });
    await json(
      await setObjectPermission(
        permission,
        profile,
        {
          dataOperations,
          fields: fields.map((field) =>
            field.fieldCode === revoke?.fieldCode ? { ...field, edit: false, view: revoke.view } : field,
          ),
          buttons: [...buttons],
        },
        objectCode,
      ),
    );
  };
  const objects = [MAIN, MODULE_OBJECTS.orgAdjustmentDetail.code, ORG, POSITION];
  if (approval) objects.push(EMPLOYMENT_OBJECT, MODULE_OBJECTS.employee.code, APPROVAL_INSTANCE_OBJECT);
  for (const object of objects) await writeObject(object);
  await makeGrantable(permission, [profile.id]);
  for (const user of [applicant, ...approvers.map(({ userId }) => userId)]) {
    await json(await grant(permission, user, profile.id), 201);
    await json(
      await api.request('PUT', `${PERMISSION}/scopes/${user}/TenantBase`, {
        ...asAdmin,
        ifMatch: 0,
        body: { kind: 'org_range', orgRanges: [subject, a, b].map((orgId) => ({ orgId, includeDescendants: false })) },
      }),
    );
  }

  const call = (method: string, path: string, options: RequestOptions = {}, user = applicant) =>
    api.request(method, path, { ...options, user, tenant: tenant.id });
  const myObject = async (objectCode: string, user = applicant) =>
    json<MyObjectPermission>(await call('GET', `${PERMISSION}/me/objects/${objectCode}`, {}, user));
  const newAdjustment = async () =>
    json<{ id: string; revision: number }>(
      await call('POST', BASE, {
        ifMatch: 0,
        body: { subject: '合成职位调整', effectiveDate: E, approvalSubjectOrgId: subject, adjustmentRange: [a, b] },
      }),
      201,
    );
  const state = (id: string) =>
    withTenant(db, tenant.id, async (tx) => {
      const [row] = resultRows<{ revision: number; approval_status: number }>(
        await tx.execute(sql`SELECT revision, approval_status FROM org_adjustments WHERE id = ${id}`),
      );
      return row!;
    });
  const positionRows = (id: string) =>
    withTenant(db, tenant.id, (tx) =>
      tx
        .select()
        .from(orgAdjustmentPositionItems)
        .where(eq(orgAdjustmentPositionItems.adjustmentId, id))
        .orderBy(orgAdjustmentPositionItems.seq),
    );
  const act = async (adjustmentId: string, actor: Person, action: 'approve' | 'edit', body: object) => {
    const [task] = await withTenant(db, tenant.id, async (tx) =>
      resultRows<{ id: string; revision: number }>(
        await tx.execute(sql`SELECT t.id, i.revision FROM approval_tasks t JOIN approval_instances i
          ON i.tenant_id=t.tenant_id AND i.id=t.instance_id
          WHERE i.business_id=${adjustmentId} AND t.status='pending' AND t.assignee_user_id=${actor.userId}`),
      ),
    );
    expect(task).toBeDefined();
    return call(
      'POST',
      `/api/tenant/approval/tasks/${task!.id}/${action}`,
      { body, ifMatch: task!.revision },
      actor.userId,
    );
  };
  const post = await json<{ id: string }>(
    await seed.request(admin.id, 'POST', '/api/tenant/job/posts', {
      ifMatch: 0,
      body: { name: '合成职务', startDate: '2020-01-01' },
    }),
    201,
  );
  return {
    seed,
    a,
    b,
    applicant,
    approvers,
    post,
    call,
    myObject,
    newAdjustment,
    state,
    positionRows,
    act,
    writeObject,
  };
}
