import { runEmploymentActivations } from '@italent/api';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { landingState } from './AC-ORG-38-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { BASE, DATE, LATER, ok, selfWorld, type SelfWorld } from './AC-TRF-F036S4-support.js';

import { cmd } from './support/tenant-api.js';

const db = useTestDb();
const OWN = '/api/tenant/self-service/transfer';

async function world(label: string) {
  const s = await selfWorld(db().db, label);
  const target = await s.w.org('合成目标部门');
  const post = await s.jobs.post();
  const position = await s.jobs.position(post);
  const person = await s.employee('合成员工', { positionId: position, postId: post });
  return { s, person, target, position, post };
}

async function approve(s: SelfWorld, draft: { id: string }, actor: string) {
  const instance = await s.w.instanceOf(draft.id, actor);
  await ok(await s.w.taskAction(s.reviewer.userId, s.w.pending(instance)[0]!.id, 'approve', instance.revision));
}

async function land(s: SelfWorld, draft: { id: string }, date = DATE) {
  s.w.setNow(`${date}T02:00:00Z`);
  const run = await runEmploymentActivations(db().db, cmd(), { tenantId: s.w.tenant.id }, { clock: s.w.clock });
  const business = await s.w.business(draft.id);
  expect(run.runs, JSON.stringify(business)).toMatchObject([{ activated: [draft.id], failed: [] }]);
  expect(business).toMatchObject({ status: 'effective' });
}

async function ownOptions(s: SelfWorld, user: string, departmentId?: string) {
  const as = s.w.as(user);
  const profile = await s.w.json<{ employee: { revision: number } }>(
    await s.api.request('GET', '/api/tenant/self-service/profile', as),
  );
  return {
    ...as,
    ifMatch: profile.employee.revision,
    idempotencyKey: 'f029-create-own',
    body: { effectiveDate: DATE, fields: departmentId ? { departmentId: departmentId.toUpperCase() } : {} },
  };
}

async function candidateIds(s: SelfWorld, userId: string, field: string) {
  const query = await s.w.json<{ items: { id: string }[] }>(
    await s.api.request('GET', `${OWN}/references/${field}?asOf=${DATE}`, s.w.as(userId)),
  );
  return query.items.map(({ id }) => id);
}

async function writeCounts(s: SelfWorld, employeeId: string) {
  const tenant = s.w.tenant.id;
  return withTenant(
    db().db,
    tenant,
    async (tx) =>
      resultRows<{ businesses: number; payloads: number; origins: number }>(
        await tx.execute(sql`SELECT
        (SELECT count(*)::int FROM employment_business_objects
          WHERE tenant_id=${tenant} AND employee_id=${employeeId}) AS businesses,
        (SELECT count(*)::int FROM employment_payload_versions
          WHERE tenant_id=${tenant} AND employee_id=${employeeId}) AS payloads,
        (SELECT count(*)::int FROM employment_field_origins
          WHERE tenant_id=${tenant} AND employee_id=${employeeId}) AS origins`),
      )[0]!,
  );
}

const candidateScenarios = [
  ['positionId', 'self'],
  ['positionId', 'generic'],
  ['departmentId', 'self'],
  ['gradeId', 'self'],
  ['professionalLineId', 'self'],
  ['dottedManagerId', 'self'],
  ['addedSubordinateIds', 'generic'],
] as const;

async function candidateScenario(field: (typeof candidateScenarios)[number][0], entry: string) {
  const { s, person, target, post } = await world(`f029-candidate-${field}-${entry}`);
  await person.positionEdit(true);
  let id: string;
  let grant = () => person.orgScope(s.source, target);
  switch (field) {
    case 'departmentId':
      await ok(
        await s.w.request(s.w.hr.id, 'PUT', `${BASE}/transfers/settings`, {
          ifMatch: 0,
          body: { unrestrictTargetDepartment: false, autoPopulate: true },
        }),
      );
      id = target;
      break;
    case 'positionId':
      id = await s.jobs.position(post, target);
      break;
    case 'gradeId':
      id = await s.jobs.grade();
      grant = () => person.referenceScope('TenantBase.JobGrade').then(() => undefined);
      break;
    case 'professionalLineId':
      id = await s.jobs.professionalLine();
      grant = () => person.referenceScope('TenantBase.JobProfessionalLine').then(() => undefined);
      break;
    case 'dottedManagerId':
      await ok(await s.formModes({ 'preset:dottedManagerId': 'editable' }));
      id = (await s.w.person('合成候选员工', target)).employeeId;
      break;
    case 'addedSubordinateIds': {
      // 实体写范围已有 B；详情页的候选范围为空。这两个数据范围可以分别配置。
      await grant();
      const object = 'TenantBase.EmploymentRecord';
      const page = `${object}.detail`;
      await ok(
        await s.admin.api.request('PUT', `/api/tenant/permission/scope-policies/TenantBase/${object}/page/${page}`, {
          ...s.admin.asAdmin,
          ifMatch: 0,
          body: { rules: [] },
        }),
      );
      id = (await s.w.person('合成候选下属', target)).employeeId;
      grant = () => person.referenceScope(page, 'page').then(() => undefined);
      break;
    }
  }
  const value = field === 'addedSubordinateIds' ? [id] : id;
  const departmentId = field === 'positionId' || field === 'departmentId' ? target : s.source;
  const options = await ownOptions(s, person.userId, departmentId);
  const fields = { departmentId, [field]: value };
  const body = { effectiveDate: DATE, fields };
  const send =
    entry === 'self'
      ? () => s.api.request('POST', OWN, { ...options, body })
      : () =>
          s.api.request('POST', `${BASE}/transfers/employees/${person.employeeId}`, {
            ...options,
            body: {
              ...body,
              initiator: 'employee',
              mode: 'application',
              formId: 'TenantBase.TransferMultiFormView',
              transferTypeCode: 'in_department',
            },
          });
  return { s, person, target, departmentId, id, value, grant, send };
}

const INVALID_REFERENCE = '引用对象不存在、未生效、已停用或不在当前租户';
const departmentDisabled = (disabledOn: string) => ({
  code: 'VALIDATION_FAILED',
  message: `任职部门已被停用（停用日期：${disabledOn}），请检查`,
  details: { reason: 'EMPLOYMENT_DEPARTMENT_DISABLED', disabledOn },
});
const invalidField = (field: string, message = INVALID_REFERENCE) => ({
  code: 'VALIDATION_FAILED',
  message,
  details: { field },
});
/** 范围外（隐藏）对象的完整错误信封：只有通用文案与请求字段，不得多带名称、状态、停用日期等（F-637）。 */
const HIDDEN_MESSAGES: Record<string, string> = {
  dottedManagerId: '经理在任职生效日必须处于在职状态且在可选范围内',
  addedSubordinateIds: '新增下属不在可选范围',
};
const hiddenBody = (field: string) => ({
  error:
    field === 'departmentId'
      ? { code: 'NOT_FOUND', message: '任职数据不存在' }
      : invalidField(field, HIDDEN_MESSAGES[field]),
});

const unavailableScenarios = [
  { field: 'departmentId', entry: 'self', resource: '/org/organizations', error: departmentDisabled('2026-10-03') },
  {
    field: 'departmentId',
    entry: 'self',
    resource: '/org/organizations',
    stopDate: '2026-10-09',
    error: departmentDisabled('2026-10-10'),
  },
  { field: 'positionId', entry: 'self', resource: '/job/positions', error: invalidField('positions') },
  { field: 'gradeId', entry: 'self', resource: '/job/grades', error: invalidField('grades') },
  {
    field: 'professionalLineId',
    entry: 'self',
    resource: '/job/professional-lines',
    error: invalidField('professional-lines'),
  },
  {
    field: 'dottedManagerId',
    entry: 'self',
    error: invalidField('managerId', '经理在任职生效日必须处于在职状态'),
  },
  {
    field: 'addedSubordinateIds',
    entry: 'generic',
    error: {
      code: 'VALIDATION_FAILED',
      message: '新增下属须为本租户在职员工且不能为本人',
      details: { reason: 'TRANSFER_PERSON_NOT_ELIGIBLE' },
    },
  },
] as const;

async function makeCandidateUnavailable(s: SelfWorld, id: string, resource?: string, stopDate?: string) {
  if (resource) {
    await ok(
      await s.w.request(s.w.hr.id, 'PATCH', `/api/tenant${resource}/${id}`, {
        ifMatch: 1,
        body: { ...(stopDate ? { stopDate } : { enabled: false }), effectiveDate: '2026-10-03' },
      }),
    );
    return;
  }
  const employee = `${BASE}/employees/${id}`;
  const { revision } = await s.w.json<{ revision: number }>(await s.w.request(s.w.hr.id, 'GET', employee));
  await ok(
    await s.w.request(s.w.hr.id, 'POST', `${employee}/businesses`, {
      ifMatch: revision,
      body: { kind: 'leave', mode: 'direct', lastWorkDate: '2026-09-30' },
    }),
    201,
  );
}

describe('AC-TRF-72 本人调动真实职位归属', () => {
  it.each(unavailableScenarios)('$field · 范围外不披露状态，范围内返回既有不可用口径', async (scenario) => {
    const { field, entry } = scenario;
    const { s, person, id, grant, send } = await candidateScenario(field, entry);
    await makeCandidateUnavailable(
      s,
      id,
      'resource' in scenario ? scenario.resource : undefined,
      'stopDate' in scenario ? scenario.stopDate : undefined,
    );
    const counts = await writeCounts(s, person.employeeId);
    const hidden = await send();
    expect(hidden.status, await hidden.clone().text()).toBe(field === 'departmentId' ? 404 : 400);
    expect(await hidden.json()).toEqual(hiddenBody(field));
    await grant();
    if (field === 'dottedManagerId') await person.referenceScope('TenantBase.EmploymentRecord');
    expect(await candidateIds(s, person.userId, field)).not.toContain(id);
    const unavailable = await send();
    expect(unavailable.status, await unavailable.clone().text()).toBe(400);
    expect(await unavailable.json()).toEqual({ error: scenario.error });
    expect(await writeCounts(s, person.employeeId)).toEqual(counts);
  });

  it.each(candidateScenarios)('%s · %s · 候选范围外拒绝且零写入，授予范围后保存', async (field, entry) => {
    const { s, person, departmentId, id, value, grant, send } = await candidateScenario(field, entry);
    const counts = await writeCounts(s, person.employeeId);
    expect(await candidateIds(s, person.userId, field)).not.toContain(id);
    const denied = await send();
    const after = await writeCounts(s, person.employeeId);
    expect(denied.status, await denied.clone().text()).toBe(field === 'departmentId' ? 404 : 400);
    expect(await denied.json()).toEqual(hiddenBody(field));
    expect(after).toEqual(counts);
    await grant();
    expect(await candidateIds(s, person.userId, field)).toContain(id);
    const saved = await s.w.json<{ id: string }>(await send(), 201);
    expect(await s.show(saved.id)).toMatchObject({ fields: { departmentId, [field]: value } });
  });

  it('本人修改草稿须复核新职位范围，撤权后同值回传仍按 DEC-950 保存', async () => {
    const { s, person, target, post } = await world('f029-candidate-patch');
    await person.positionEdit(true);
    const positionId = await s.jobs.position(post, target);
    const draft = await s.draftOf(person, { departmentId: target });
    const counts = await writeCounts(s, person.employeeId);
    expect(await candidateIds(s, person.userId, 'positionId')).not.toContain(positionId);
    const denied = await s.patch(person, draft.id, { fields: { positionId } });
    const after = await writeCounts(s, person.employeeId);
    expect(denied.status, await denied.clone().text()).toBe(400);
    expect(await denied.json()).toEqual(hiddenBody('positionId'));
    expect(after).toEqual(counts);
    await person.orgScope(s.source, target);
    expect(await candidateIds(s, person.userId, 'positionId')).toContain(positionId);
    await ok(await s.patch(person, draft.id, { fields: { positionId } }));
    await person.orgScope(s.source);
    expect(await candidateIds(s, person.userId, 'positionId')).not.toContain(positionId);
    await ok(await s.patch(person, draft.id, { fields: { positionId: positionId.toUpperCase() } }));
    expect(await s.show(draft.id)).toMatchObject({ fields: { departmentId: target, positionId } });
  });

  it.each([true, false])('本人预览、提交、重放与落地，跨部门=%s', async (crosses) => {
    const { s, person, target, position } = await world(`f029-own-${crosses}`);
    const departmentId = crosses ? target : s.source;
    const options = await ownOptions(s, person.userId, departmentId);
    const preview = await s.w.json(
      await s.api.request('POST', `${OWN}/preview`, { ...s.w.as(person.userId), body: options.body }),
    );
    expect(preview).toMatchObject({
      positionCleared: crosses,
      fields: { departmentId },
    });
    expect(JSON.stringify(preview)).not.toContain(position);
    expect(preview).not.toHaveProperty('form.fieldModes.preset:positionId');
    const saved = await s.w.json<{ id: string }>(await s.api.request('POST', OWN, options), 201);
    const replay = await s.w.json<{ id: string }>(await s.api.request('POST', OWN, options), 201);
    expect(replay.id).toBe(saved.id);
    expect(await s.show(saved.id)).toMatchObject({ fields: { positionId: crosses ? null : position } });
    expect(await s.originKinds(saved.id, 'preset:positionId')).toEqual(
      crosses ? expect.arrayContaining(['inherit', 'fallback']) : ['inherit'],
    );
    await approve(s, saved, person.userId);
    await land(s, saved);
    expect(await s.w.business(saved.id)).toMatchObject({
      record: { fields: { departmentId, positionId: crosses ? null : position } },
    });
  });

  it('DEC-1100 有职位编辑权的本人可选择新部门职位，并以员工输入落地', async () => {
    const { s, person, target, post } = await world('f029-position-authorized');
    await person.positionEdit(true);
    const positionId = await s.jobs.position(post, target);
    await person.orgScope(s.source, target);
    expect(await candidateIds(s, person.userId, 'positionId')).toContain(positionId);
    const options = await ownOptions(s, person.userId, target);
    const body = { ...options.body, fields: { ...options.body.fields, positionId } };
    const saved = await s.w.json<{ id: string }>(await s.api.request('POST', OWN, { ...options, body }), 201);
    const preview = await s.w.json(await s.api.request('POST', `${OWN}/preview`, { ...s.w.as(person.userId), body }));
    expect(preview).toMatchObject({
      positionCleared: false,
      form: { fieldModes: { 'preset:positionId': 'editable' } },
      fields: { departmentId: target, positionId },
    });
    expect(await s.origin(saved.id, 'positionId')).toEqual({ value: positionId, kind: 'employee-input' });
    await approve(s, saved, person.userId);
    await land(s, saved);
    expect(await s.w.business(saved.id)).toMatchObject({ record: { fields: { departmentId: target, positionId } } });
  });

  it('DEC-1100 无职位编辑权的本人指定新部门职位返回 FORBIDDEN', async () => {
    const { s, person, target, post } = await world('f029-position-forbidden');
    const positionId = await s.jobs.position(post, target);
    const options = await ownOptions(s, person.userId, target);
    const body = { ...options.body, fields: { ...options.body.fields, positionId } };
    const response = await s.api.request('POST', OWN, { ...options, body });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('DEC-1100 有职位编辑权也不能选择其他部门的职位', async () => {
    const { s, person, target, position } = await world('f029-position-outside');
    await person.positionEdit(true);
    const options = await ownOptions(s, person.userId, target);
    const body = { ...options.body, fields: { ...options.body.fields, positionId: position } };
    const response = await s.api.request('POST', OWN, { ...options, body });
    expect(response.status, await response.clone().text()).toBe(400);
    expect(await response.json()).toMatchObject({ error: { details: { field: 'positionId' } } });
  });

  it('本人草稿改 B 后回落，备注保存不改变来源；改回 A 则恢复', async () => {
    const { s, person, target, position } = await world('f029-restore');
    const draft = await s.draftOf(person);
    expect(await s.origin(draft.id, 'positionId')).toEqual({ value: position, kind: 'inherit' });
    await ok(await s.patch(person, draft.id, { fields: { departmentId: target, positionId: position.toUpperCase() } }));
    expect(await s.show(draft.id)).toMatchObject({ fields: { departmentId: target, positionId: null } });
    await ok(await s.patch(person, draft.id, { fields: { remarks: '合成备注', positionId: null } }));
    expect(await s.originKinds(draft.id, 'preset:positionId')).toHaveLength(2);
    await ok(await s.patch(person, draft.id, { fields: { departmentId: s.source } }));
    expect(await s.origin(draft.id, 'positionId')).toEqual({ value: position, kind: 'inherit' });
    expect(await s.originKinds(draft.id, 'preset:positionId')).toEqual(
      expect.arrayContaining(['inherit', 'fallback', 'restore']),
    );
  });

  it('审批节点可补目标部门职位，落地保留审批来源', async () => {
    const { s, person, target, post } = await world('f029-approval');
    const options = await ownOptions(s, person.userId, target);
    const saved = await s.w.json<{ id: string }>(await s.api.request('POST', OWN, options), 201);
    const position = await s.jobs.position(post, target);
    await s.reviewEdit(person, saved.id, { positionId: position });
    expect(await s.origin(saved.id, 'positionId')).toEqual({ value: position, kind: 'approval-edit' });
    await approve(s, saved, person.userId);
    await land(s, saved);
    expect(await s.w.business(saved.id)).toMatchObject({ record: { fields: { positionId: position } } });
  });

  it('审批补入的职位回落后，额外保存备注不丢失延迟继承', async () => {
    const { s, person, target, position } = await world('f029-deferred');
    await ok(await s.formModes({ 'preset:positionId': 'absent' }));
    const draft = await s.draftOf(person);
    expect(await s.originKinds(draft.id, 'preset:positionId')).toEqual(['deferred']);
    await ok(await s.submit(person, draft.id));
    await s.reviewEdit(person, draft.id, { positionId: position }, true);
    await ok(await s.patch(person, draft.id, { fields: { departmentId: target } }));
    expect(await s.show(draft.id)).toMatchObject({ fields: { departmentId: target, positionId: null } });
    await ok(await s.patch(person, draft.id, { fields: { remarks: '合成备注' } }));
    expect(await s.originKinds(draft.id, 'preset:positionId')).toEqual(
      expect.arrayContaining(['deferred', 'approval-edit', 'fallback']),
    );
    await ok(await s.submit(person, draft.id));
    await approve(s, draft, person.userId);
    await land(s, draft);
    expect(await s.w.business(draft.id)).toMatchObject({ record: { fields: { positionId: null } } });
    expect(await s.origin(draft.id, 'positionId')).toEqual({ value: null, kind: 'resolved' });
  });

  it('审批明确清空尚待继承的职位，落地不再从前驱取值', async () => {
    const { s, person } = await world('f029-approval-clear');
    await ok(await s.formModes({ 'preset:positionId': 'absent' }));
    const draft = await s.draftOf(person);
    await ok(await s.submit(person, draft.id));
    await s.reviewEdit(person, draft.id, { positionId: null });
    expect(await s.origin(draft.id, 'positionId')).toEqual({ value: null, kind: 'approval-edit' });
    await approve(s, draft, person.userId);
    await land(s, draft);
    expect(await s.w.business(draft.id)).toMatchObject({ record: { fields: { positionId: null } } });
  });

  it('历史任职补职位仅向后替换匹配值，来源登记为 HR 补录与向后更新', async () => {
    const { s, person, target, post } = await world('f029-history');
    const options = await ownOptions(s, person.userId, target);
    const saved = await s.w.json<{ id: string }>(await s.api.request('POST', OWN, options), 201);
    await approve(s, saved, person.userId);
    await land(s, saved);

    const later = await s.w.json<{ id: string }>(
      await s.w.request(s.w.hr.id, 'POST', `${BASE}/employees/${person.employeeId}/businesses`, {
        ifMatch: (await ownOptions(s, person.userId, target)).ifMatch,
        body: {
          kind: 'transfer',
          mode: 'direct',
          effectiveDate: LATER,
          fields: { departmentId: target, positionId: null },
        },
      }),
      201,
    );
    s.w.setNow('2026-11-01T02:00:00Z');
    const parent = await s.jobs.position(post, target);
    const manager = await s.w.person('合成职位上级任岗人', target, { positionId: parent });
    const position = await s.jobs.position(post, target, parent);
    await ok(await s.hrEditCurrent(person, { positionId: position }, undefined, saved.id));
    expect(await s.origin(saved.id, 'positionId')).toEqual({ value: position, kind: 'hr-record' });
    expect(await s.origin(later.id, 'positionId')).toEqual({ value: position, kind: 'forward-update' });
    for (const id of [saved.id, later.id]) {
      expect(await s.w.business(id)).toMatchObject({ record: { fields: { directManagerId: manager.employeeId } } });
      expect(await s.originKinds(id, 'preset:directManagerId')).toContain('derive-edit');
    }
  });
});

describe('F-029 第 2 轮：本人调动按解析后的职位校验', () => {
  it('部门延迟、职位普通继承：本人不填部门也能提交，同部门落地保留原职位', async () => {
    const { s, person, position, target, post } = await world('f029-deferred-dept');
    await ok(await s.formModes({ 'preset:departmentId': 'absent', 'preset:positionId': 'readonly' }));

    const options = await ownOptions(s, person.userId);
    const saved = await s.w.json<{ id: string }>(await s.api.request('POST', OWN, options), 201);
    expect(await s.show(saved.id)).toMatchObject({ fields: { departmentId: null, positionId: position } });
    expect(await s.originKinds(saved.id, 'preset:departmentId')).toEqual(['deferred']);
    expect(await s.origin(saved.id, 'positionId')).toEqual({ value: position, kind: 'inherit' });

    const outside = await s.jobs.position(post, target);
    const instance = await s.w.instanceOf(saved.id, person.userId);
    const task = s.w.pending(instance)[0]!;
    const denied = await s.w.taskAction(s.reviewer.userId, task.id, 'edit', instance.revision, {
      fields: { positionId: outside },
    });
    await ok(denied, 400);
    expect(await denied.json()).toMatchObject({ error: { details: { field: 'positionId' } } });
    expect(await s.origin(saved.id, 'positionId')).toEqual({ value: position, kind: 'inherit' });

    await approve(s, saved, person.userId);
    await land(s, saved);
    expect(await s.w.business(saved.id)).toMatchObject({
      record: { fields: { departmentId: s.source, positionId: position } },
    });
  });

  it('到期时审批覆盖职位改属别部门，继承职位仍匹配严格职位编制并落地', async () => {
    const { s, person, target, post, position } = await world('f029-due-fallback');
    const override = await s.jobs.position(post);
    const saved = await s.w.json<{ id: string }>(
      await s.api.request('POST', OWN, await ownOptions(s, person.userId, s.source)),
      201,
    );
    await s.reviewEdit(person, saved.id, { positionId: override });
    await approve(s, saved, person.userId);
    expect(await s.show(saved.id)).toMatchObject({ status: 'approved', fields: { positionId: override } });

    const jobPath = `/api/tenant/job/positions/${override}`;
    const job = await s.w.json<{ revision: number }>(await s.w.request(s.w.hr.id, 'GET', jobPath));
    await ok(
      await s.w.request(s.w.hr.id, 'PATCH', jobPath, {
        ifMatch: job.revision,
        body: { orgId: target, effectiveDate: DATE },
      }),
    );
    const scheme = await s.w.json<{ id: string }>(
      await s.w.request(s.w.hr.id, 'POST', '/api/tenant/establishment/schemes', {
        ifMatch: 0,
        body: {
          name: '合成职位严格编制',
          periodType: 'annual',
          maintenanceMode: 'local',
          startDate: '2026-01-01',
          subdivision: 'position',
          unmatchedPolicy: 'reject',
        },
      }),
      201,
    );
    await ok(
      await s.w.request(s.w.hr.id, 'POST', '/api/tenant/establishment/capacities', {
        ifMatch: 0,
        body: {
          orgId: s.source,
          schemeId: scheme.id,
          periodStart: '2026-01-01',
          strictControl: true,
          subdivisions: [{ positionId: position, localCapacity: 2, inclusiveCapacity: null }],
        },
      }),
      201,
    );

    await land(s, saved);
    expect(await s.w.business(saved.id)).toMatchObject({
      record: { fields: { departmentId: s.source, positionId: position } },
    });
    expect(await s.origin(saved.id, 'positionId')).toEqual({ value: position, kind: 'inherit' });
    expect((await s.originKinds(saved.id, 'preset:positionId')).filter((kind) => kind === 'fallback')).toEqual([
      'fallback',
    ]);
  });
});

it('AC-TRF-72 F-029 第 4 轮：迟到本人调动后纯复制组织调整继承清空的职位', async () => {
  const { s, person, target, position } = await world('f029-late-copy-position');
  const { w } = s;
  const options = await ownOptions(s, person.userId, target);
  const saved = await w.json<{ id: string }>(
    await s.api.request('POST', OWN, { ...options, body: { ...options.body, effectiveDate: '2026-10-05' } }),
    201,
  );
  await approve(s, saved, person.userId);
  expect(await w.business(saved.id)).toMatchObject({
    status: 'approved',
    record: null,
    fields: { departmentId: target, positionId: null },
  });

  const orgPath = `/api/tenant/org/organizations/${s.source}`;
  let org = await w.json<{ revision: number }>(await w.request(w.hr.id, 'GET', orgPath));
  for (const effectiveDate of ['2026-10-07', '2026-10-11']) {
    org = await w.json<{ revision: number }>(
      await w.request(w.hr.id, 'PATCH', orgPath, {
        ifMatch: org.revision,
        body: { name: `合成改名-${effectiveDate}`, effectiveDate, addEmployment: true },
      }),
    );
  }
  const state = () => landingState(db().db, w.tenant.id, person.employeeId);
  const before = await state();
  const inside = before.timeline.find(({ date }) => date === '2026-10-07')!;
  const later = before.timeline.find(({ date }) => date === '2026-10-11')!;
  expect(before.origins).toContainEqual({
    id: later.id,
    field: 'preset:positionId',
    kind: 'copy',
    source: inside.id,
    value: position,
  });

  await land(s, saved, '2026-10-10');
  expect(await w.business(saved.id)).toMatchObject({
    record: { fields: { departmentId: target, positionId: null } },
  });
  const after = await state();
  expect(after.timeline.map(({ id }) => id)).toEqual([person.recordId, inside.id, saved.id, later.id]);
  expect
    .soft(await w.business(later.id))
    .toMatchObject({ record: { fields: { departmentId: target, positionId: null } } });
  expect
    .soft(after.origins.filter(({ id, field }) => id === later.id && field === 'preset:positionId').slice(-1))
    .toEqual([{ id: later.id, field: 'preset:positionId', kind: 'copy', source: saved.id, value: null }]);
});
