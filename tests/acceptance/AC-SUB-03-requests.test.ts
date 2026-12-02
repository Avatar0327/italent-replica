import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { installApprovalFallbacks } from './AC-APV-support.js';
import { personnelSession } from './AC-SUB-support.js';
import { tenantApi } from './support/tenant-api.js';
const database = useTestDb();

it('DEC-085 本人自助权限不依赖管理范围，不能代他人、改清单外字段或直接写子集', async () => {
  const db = database().db;
  const s = await personnelSession(db, 'self-service-only');
  // R1-T07：自助申请提交即发起审批，须有已发布流程（DEC-017）；本文件只验证申请本身，安装兜底流程。
  await installApprovalFallbacks(db, s.tenant.id, s.user.id);
  const otherResponse = await s.api.request('POST', '/api/tenant/employment/employees', {
    ...s.as,
    ifMatch: 0,
    body: { name: '另一员工', code: `OTHER_${randomUUID().replaceAll('-', '')}` },
  });
  const other = (await otherResponse.json()) as { id: string };
  await withTenant(db, s.tenant.id, (tx) =>
    tx.execute(sql`INSERT INTO permission_user_person_links
      (tenant_id,user_id,employee_id) VALUES(${s.tenant.id},${s.user.id},${s.employee.id})`),
  );
  await s.api.request('PUT', '/api/tenant/settings/personnel.self_service_fields', {
    ...s.as,
    ifMatch: 0,
    body: { value: { education: ['school'] } },
  });
  const api = tenantApi(db, {
    authorize: ({ action, resource }) =>
      action === 'object.button' && resource === 'TenantBase.PersonalInformationChange#self-service-submit@list',
  });
  const request = (body: object) =>
    api.request('POST', '/api/tenant/personnel/change-requests', { ...s.as, ifMatch: 0, body });

  expect(
    (await request({ employeeId: s.employee.id, subset: 'education', values: { school: '自助大学' } })).status,
  ).toBe(201);
  const requests = () =>
    withTenant(db, s.tenant.id, (tx) =>
      tx.execute(sql`SELECT id, revision FROM personnel_change_requests ORDER BY id`),
    );
  const beforeInjection = await requests();
  const injected = await request({
    employeeId: s.employee.id,
    subset: 'education',
    values: { school: '自助大学', nativeRegionCode: '110000' },
  });
  expect(injected.status).toBe(400);
  expect(await injected.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
  expect(await requests()).toEqual(beforeInjection);
  expect((await request({ employeeId: other.id, subset: 'education', values: { school: '越权' } })).status).toBe(404);
  expect((await request({ employeeId: s.employee.id, subset: 'education', values: { degree: '清单外' } })).status).toBe(
    403,
  );
  expect(
    (
      await api.request('POST', `/api/tenant/personnel/employees/${s.employee.id}/subsets/education`, {
        ...s.as,
        ifMatch: 0,
        body: { school: '直接写入' },
      })
    ).status,
  ).toBe(403);
});

it('AC-SUB-03 自助申请先待审批，可信审批完成后来源为申请 ID，重复执行不重复写入', async () => {
  const db = database().db;
  const s = await personnelSession(db);
  // R1-T07：自助申请提交即发起审批，须有已发布流程（DEC-017）；本文件只验证申请本身，安装兜底流程。
  await installApprovalFallbacks(db, s.tenant.id, s.user.id);
  await withTenant(db, s.tenant.id, (tx) =>
    tx.execute(sql`INSERT INTO permission_user_person_links
    (tenant_id,user_id,employee_id) VALUES(${s.tenant.id},${s.user.id},${s.employee.id})`),
  );
  expect(
    (
      await s.api.request('PUT', '/api/tenant/settings/personnel.self_service_fields', {
        ...s.as,
        ifMatch: 0,
        body: { value: { education: ['school', 'educationLevel'] } },
      })
    ).status,
  ).toBe(200);
  const response = await s.request('POST', '/change-requests', {
    ifMatch: 0,
    body: { employeeId: s.employee.id, subset: 'education', values: { school: '申请大学', educationLevel: '硕士' } },
  });
  expect(response.status).toBe(201);
  const request = (await response.json()) as { id: string; revision: number };
  expect(request).toMatchObject({ status: 'pending_approval' });
  expect(await (await s.request('GET', s.path('education'))).json()).toMatchObject({ items: [] });
  expect((await s.request('POST', `/change-requests/${request.id}/approve`, { ifMatch: 1 })).status).toBe(404);
  const { applyApprovedChange } = await import('../../apps/api/src/modules/personnel/change-requests.js');
  const ctx = {
    tenantId: s.tenant.id,
    userId: s.user.id,
    timezone: s.tenant.timezone,
    commandId: randomUUID(),
    expectedRevision: request.revision,
    now: new Date('2026-10-01T01:00:00Z'),
  };
  const first = await applyApprovedChange(db, ctx, request.id);
  expect(await applyApprovedChange(db, ctx, request.id)).toEqual(first);
  const items = (await (await s.request('GET', s.path('education'))).json()) as {
    items: { id: string; revision: number }[];
  };
  expect(items).toMatchObject({ items: [{ school: '申请大学', sourceType: 'self_service', sourceId: request.id }] });
  const applied = items.items[0] as { id: string; revision: number };
  const edited = await s.request('PATCH', `${s.path('education')}/${applied.id}`, {
    ifMatch: applied.revision,
    body: { school: 'HR复核大学' },
  });
  expect(await edited.json()).toMatchObject({ sourceType: 'hr_direct', sourceId: null });
  expect(await (await s.request('GET', `${s.path('education')}/${applied.id}/history`)).json()).toMatchObject({
    items: [
      { sourceType: 'hr_direct', sourceId: null },
      { sourceType: 'self_service', sourceId: request.id },
    ],
  });
});

it('AC-SUB-01 客户端不能伪造系统来源字段', async () => {
  const s = await personnelSession(database().db);
  expect(
    (
      await s.request('POST', s.path('education'), {
        ifMatch: 0,
        body: { school: '合成大学', sourceType: 'self_service', sourceId: randomUUID() },
      })
    ).status,
  ).toBe(400);
});

it('自助申请绑定本人；不同 patch 的同键请求冲突；目标版本过期不部分落地', async () => {
  const db = database().db;
  const s = await personnelSession(db);
  // R1-T07：自助申请提交即发起审批，须有已发布流程（DEC-017）；本文件只验证申请本身，安装兜底流程。
  await installApprovalFallbacks(db, s.tenant.id, s.user.id);
  const payload = { employeeId: s.employee.id, subset: 'education', values: { school: '申请大学' } };
  expect((await s.request('POST', '/change-requests', { ifMatch: 0, body: payload })).status).toBe(404);
  await withTenant(db, s.tenant.id, (tx) =>
    tx.execute(sql`INSERT INTO permission_user_person_links
    (tenant_id,user_id,employee_id) VALUES(${s.tenant.id},${s.user.id},${s.employee.id})`),
  );
  expect(
    (
      await s.api.request('PUT', '/api/tenant/settings/personnel.self_service_fields', {
        ...s.as,
        ifMatch: 0,
        body: { value: { education: ['school'] } },
      })
    ).status,
  ).toBe(200);
  const item = await s.add('education', { school: '原始值' });
  const body = { ...payload, recordId: item.id, targetRevision: item.revision };
  const key = randomUUID();
  const first = await s.request('POST', '/change-requests', { ifMatch: 0, body, idempotencyKey: key });
  expect(first.status).toBe(201);
  const request = (await first.json()) as { id: string; revision: number };
  expect(
    (
      await s.request('POST', '/change-requests', {
        ifMatch: 0,
        body: { ...body, values: { school: '另一个内容' } },
        idempotencyKey: key,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await s.request('PATCH', `${s.path('education')}/${item.id}`, {
        ifMatch: 1,
        body: { school: 'HR新值' },
      })
    ).status,
  ).toBe(200);
  const { applyApprovedChange } = await import('../../apps/api/src/modules/personnel/change-requests.js');
  const ctx = {
    tenantId: s.tenant.id,
    userId: s.user.id,
    timezone: s.tenant.timezone,
    commandId: randomUUID(),
    expectedRevision: request.revision,
    now: new Date('2026-10-01T01:00:00Z'),
  };
  await expect(applyApprovedChange(db, ctx, request.id)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  expect(await (await s.request('GET', `/change-requests/${request.id}`)).json()).toMatchObject({
    status: 'pending_approval',
    revision: 1,
  });
  expect(await (await s.request('GET', `${s.path('education')}/${item.id}`)).json()).toMatchObject({
    school: 'HR新值',
    sourceType: 'hr_direct',
  });
  await withTenant(db, s.tenant.id, (tx) =>
    tx.execute(sql`DELETE FROM permission_user_person_links
    WHERE tenant_id=${s.tenant.id} AND user_id=${s.user.id}`),
  );
  expect((await s.request('POST', '/change-requests', { ifMatch: 0, body, idempotencyKey: key })).status).toBe(404);
});
