import { randomUUID } from 'node:crypto';
import { grantMembership, sql, withTenant, type Db } from '@italent/db';
import { MODULE_OBJECTS, type ObjectDefinition } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { auditApi } from './AC-AUD-support.js';
import { withLoginEmail, type EmploymentBusiness, type EmploymentRecord } from './AC-EMP-support.js';
import { resultRows } from './AC-ORG-support.js';
import {
  addMember,
  createProfile,
  grant,
  makeGrantable,
  seedPermissionWorld,
  setObjectPermission,
  type PermissionWorld,
  type ProfileBody,
} from './AC-PRM-support.js';
import { memberWithAdminRole } from './AC-PRM-users-support.js';
import { cmd, tenantApi, type RequestOptions } from './support/tenant-api.js';

const database = useTestDb();
const clock = () => new Date('2026-10-01T01:00:00Z');
const base = '/api/tenant/employment';
const placeField = 'placeRegionCode';
const province = '440000';
const municipality = '110000';
const formId = 'TenantBase.TransferMultiFormView';
const employment = MODULE_OBJECTS.employmentRecord;
type AdjacentGrant = 'place' | 'nativeRegionCode' | 'province' | 'hidden';

async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return (await response.json()) as T;
}

async function setRights(
  world: PermissionWorld,
  profile: ProfileBody,
  object: ObjectDefinition,
  hidden: readonly string[] = [],
  readOnly: readonly string[] = [],
) {
  await json(
    await setObjectPermission(
      world,
      profile,
      {
        dataOperations: { create: true, update: true, delete: false },
        fields: object.fields.map((field) => ({
          fieldCode: field.code,
          view: !hidden.includes(field.code),
          edit: !field.system && !hidden.includes(field.code) && !readOnly.includes(field.code),
        })),
        buttons: object.buttons.map(({ code, level }) => ({ buttonCode: code, level })),
      },
      object.code,
    ),
  );
}

async function giveProfile(world: PermissionWorld, user: string, code: string) {
  const profile = await createProfile(world, code);
  await makeGrantable(world, [profile.id]);
  await json(await grant(world, user, profile.id), 201);
  return profile;
}

async function setupTenant(db: Db, label?: string) {
  const world = await seedPermissionWorld(db, label);
  const api = tenantApi(db, { authorize: undefined, clock });
  const admin = world.asAdmin;
  const profile = await giveProfile(world, admin.user, label ? `${label}_Admin` : 'f605-fixtures');
  for (const object of [MODULE_OBJECTS.organization, MODULE_OBJECTS.employee, employment])
    await setRights(world, profile, object);
  await json(
    await api.request('PUT', `/api/tenant/permission/profiles/${profile.id}/data-scopes/TenantBase`, {
      ...admin,
      ifMatch: 0,
      body: { targetKind: 'app', targetCode: '', seeAll: true },
    }),
  );

  const createOrg = (name: string) =>
    api
      .request('POST', '/api/tenant/org/organizations', {
        ...admin,
        ifMatch: 0,
        body: { name, establishedOn: '2025-01-01', parents: { admin: { parentId: admin.tenant } } },
      })
      .then((r) => json<{ id: string }>(r, 201));
  const inside = (await createOrg(label ? `${label}_Inside` : '合成在授权范围内部门')).id;
  const outside = (await createOrg(label ? `${label}_Outside` : '合成在授权范围外部门')).id;
  async function hire(name: string, fields: object, loginEmail?: string) {
    const employee = await json<{ id: string; revision: number }>(
      await api.request('POST', `${base}/employees`, {
        ...admin,
        ifMatch: 0,
        body: { name, code: `${label ?? 'F605'}_${randomUUID()}` },
      }),
      201,
    );
    const start = await json<EmploymentBusiness>(
      await api.request('POST', `${base}/employees/${employee.id}/businesses`, {
        ...admin,
        ifMatch: employee.revision,
        body: withLoginEmail(employee.id, {
          kind: 'hire',
          mode: 'direct',
          effectiveDate: '2026-01-01',
          fields: { departmentId: inside, ...fields },
          ...(loginEmail ? { loginEmail } : {}),
        }),
      }),
      201,
    );
    return { employee, start };
  }
  const subject = await hire(
    label ? `${label}_Employee` : '合成员工',
    { place: label ? `${label}_Place` : '合成原地点', placeRegionCode: municipality },
    label ? `${label}_Employee@example.com` : undefined,
  );
  return { world, api, admin, inside, outside, hire, ...subject };
}

type TenantFixture = Awaited<ReturnType<typeof setupTenant>>;

async function setupHr(f: TenantFixture, user: string, label = 'f605-hr') {
  const as = { user, tenant: f.admin.tenant };
  const profile = await giveProfile(f.world, user, label);
  await setRights(f.world, profile, MODULE_OBJECTS.employee);
  const scope = async (orgIds: string[], revision: number) =>
    json(
      await f.api.request('PUT', `/api/tenant/permission/scopes/${user}/TenantBase`, {
        ...f.admin,
        ifMatch: revision,
        body: { kind: 'org_range', orgRanges: orgIds.map((orgId) => ({ orgId, includeDescendants: false })) },
      }),
    );
  await scope([f.inside], 0);
  const request = (method: string, path: string, options?: RequestOptions) =>
    f.api.request(method, path, { ...options, ...as });
  const revision = async (path: string) => (await json<{ revision: number }>(await request('GET', path))).revision;
  const configure = async (mode: AdjacentGrant, readOnly = false) => {
    const hidden = mode === 'province' ? [] : [placeField, ...(mode === 'nativeRegionCode' ? ['place'] : [])];
    await setRights(f.world, profile, employment, hidden, readOnly ? [placeField] : []);
    await json(
      await setObjectPermission(
        f.world,
        profile,
        {
          dataOperations: { create: true, update: true, delete: false },
          fields: [
            { fieldCode: 'nativeRegionCode', view: mode === 'nativeRegionCode', edit: mode === 'nativeRegionCode' },
          ],
          buttons: [],
        },
        'TenantBase.EmployeeInformation',
      ),
    );
  };
  return { as, scope, request, revision, configure };
}

function effects(db: Db, tenantId: string) {
  return withTenant(db, tenantId, async (tx) =>
    resultRows(
      await tx.execute(sql`
    SELECT
      (SELECT jsonb_object_agg(id, revision) FROM employment_employees) AS employees,
      (SELECT jsonb_object_agg(id, revision) FROM employment_business_objects) AS businesses,
      (SELECT count(*) FROM employment_payload_versions) AS versions,
      (SELECT count(*) FROM employment_records) AS records,
      (SELECT count(*) FROM employment_state_events) AS states,
      (SELECT count(*) FROM employment_outbox) AS outbox,
      (SELECT count(*) FROM audit_events) AS audits,
      (SELECT count(*) FROM command_ledger WHERE response_status BETWEEN 200 AND 299) AS succeeded
  `),
    ),
  );
}

const routes = [
  { name: '新增任职', status: 201, path: 'businesses' },
  { name: '业务更正', status: 200, path: 'business' },
  { name: '单条记录编辑', status: 200, path: 'record' },
  { name: '批量记录编辑', status: 200, path: 'batch' },
  { name: '继承预览', status: 200, path: 'inherit' },
  { name: '新增前向预览', status: 200, path: 'create-preview' },
  { name: '记录前向预览', status: 200, path: 'edit-preview' },
  { name: 'HR 调动预览', status: 200, path: 'transfer-preview' },
] as const;

describe('AC-HA-F605-02 经真实授权器校验任职省份 HTTP 入口', () => {
  let f: TenantFixture;
  let hr: Awaited<ReturnType<typeof setupHr>>;
  let draft: EmploymentBusiness;
  const transferForm = (fields: object) => ({
    mode: 'application',
    effectiveDate: '2026-11-01',
    fields: { departmentId: f.inside, ...fields },
  });
  const transfer = (fields: object) => ({ kind: 'transfer', ...transferForm(fields) });

  beforeAll(async () => {
    f = await setupTenant(database().db);
    hr = await setupHr(f, (await addMember(f.world, 'f605-hr')).id);
    draft = await json<EmploymentBusiness>(
      await f.api.request('POST', `${base}/employees/${f.employee.id}/businesses`, {
        ...f.admin,
        ifMatch: f.start.employeeRevision,
        body: transfer({}),
      }),
      201,
    );
    await json(
      await f.api.request('PUT', `${base}/transfers/forms/${formId}`, {
        ...f.admin,
        ifMatch: 0,
        body: { name: '合成省份表单', group: 'transfer', fieldModes: { 'preset:placeRegionCode': 'editable' } },
      }),
    );
  });

  async function call(route: (typeof routes)[number], fields: object) {
    const employee = `${base}/employees/${f.employee.id}`;
    const record = `${base}/records/${f.start.id}`;
    const business = `${base}/businesses/${draft.id}`;
    switch (route.path) {
      case 'businesses':
        return hr.request('POST', `${employee}/businesses`, {
          ifMatch: await hr.revision(employee),
          body: transfer(fields),
        });
      case 'business':
        return hr.request('PATCH', business, { ifMatch: await hr.revision(business), body: { fields } });
      case 'record':
        return hr.request('PATCH', record, { ifMatch: await hr.revision(record), body: { fields } });
      case 'batch':
        return hr.request('POST', `${base}/records/batch-edit`, {
          body: { items: [{ id: f.start.id, revision: await hr.revision(record) }], patch: { fields } },
        });
      case 'inherit':
        return hr.request('POST', `${employee}/preview`, { body: transfer(fields) });
      case 'create-preview':
        return hr.request('POST', `${employee}/forward-update-preview`, { body: transfer(fields) });
      case 'edit-preview':
        return hr.request('POST', `${record}/forward-update-preview`, { body: { fields } });
      case 'transfer-preview':
        return hr.request('POST', `${base}/transfers/employees/${f.employee.id}/preview`, {
          body: { initiator: 'hr', transferTypeCode: 'in_department', formId, ...transferForm(fields) },
        });
    }
  }

  it.each(
    routes.flatMap((route) => (['place', 'nativeRegionCode'] as const).map((adjacent) => ({ ...route, adjacent }))),
  )('$name：仅有相邻字段 $adjacent 时拒绝有效省份 440000', async (route) => {
    await hr.configure(route.adjacent);
    const fields = route.adjacent === 'place' ? { place: '合成地点对照' } : { remarks: '合成业务对照' };
    const control = await call(route, fields);
    expect(control.status, await control.clone().text()).toBe(route.status);

    const before = await effects(f.world.db, f.admin.tenant);
    const denied = await call(route, { ...fields, placeRegionCode: province });
    expect(await json(denied, 403)).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(await effects(f.world.db, f.admin.tenant)).toEqual(before);
  });
});

it('AC-HA-F605-04 真实范围内创建、编辑、清空；撤权或缩范围拒绝预演及原命令重放', async () => {
  const { db } = database();
  const label = 'ZZ_F605P3_Scoped';
  const f = await setupTenant(db, label);
  const hr = await setupHr(f, (await addMember(f.world, `${label}_HR`)).id, `${label}_HR`);
  await hr.configure('province');
  const employee = `${base}/employees/${f.employee.id}`;
  const path = `${employee}/import`;
  const preview = `${path}/forward-update-preview`;
  const editableFields = async (objectCode: string) =>
    (
      await json<{ editableFields: string[] }>(
        await hr.request('GET', `/api/tenant/permission/me/objects/${objectCode}`),
      )
    ).editableFields;
  const snapshot = async () => ({
    effects: await effects(db, f.admin.tenant),
    records: await json(await f.api.request('GET', `${employee}/records`, f.admin)),
    successfulImports: await withTenant(db, f.admin.tenant, async (tx) =>
      resultRows(
        await tx.execute(sql`SELECT id, command_id FROM audit_operation_logs
          WHERE tenant_id=${f.admin.tenant}::uuid AND behavior='import' AND success_count > 0 ORDER BY id`),
      ),
    ),
  });
  const edit = async (id: string, value: string | null) => ({
    operation: 'edit',
    id,
    revision: await hr.revision(`${base}/records/${id}`),
    patch: { fields: { placeRegionCode: value } },
  });
  const save = async (item: object, value: string | null) => {
    const input = { ifMatch: await hr.revision(employee), idempotencyKey: randomUUID(), body: { items: [item] } };
    const before = await snapshot();
    expect(await json(await hr.request('POST', preview, { body: input.body }))).toMatchObject({ items: [{}] });
    expect(await snapshot()).toEqual(before);
    const receipt = await json<{ items: EmploymentBusiness[] }>(await hr.request('POST', path, input));
    expect(receipt).toMatchObject({ items: [{ record: { fields: { placeRegionCode: value } } }] });
    const saved = await snapshot();
    expect(await json(await hr.request('POST', path, input))).toEqual(receipt);
    expect(await snapshot()).toEqual(saved);
    return { input, id: receipt.items[0]!.id };
  };
  const created = await save(
    {
      operation: 'create',
      business: {
        kind: 'transfer',
        mode: 'direct',
        effectiveDate: '2026-09-12',
        fields: { placeRegionCode: province },
      },
    },
    province,
  );
  const edited = await save(await edit(f.start.id, province), province);
  const cleared = await save(await edit(created.id, null), null);
  const inputs = [created.input, edited.input, cleared.input];

  async function denied(status: number, code: string, checkFresh = false) {
    const before = await snapshot();
    for (const input of inputs) {
      expect(await json(await hr.request('POST', preview, { body: input.body }), status)).toMatchObject({
        error: { code },
      });
      expect(await json(await hr.request('POST', path, input), status)).toMatchObject({ error: { code } });
      if (checkFresh) {
        const fresh = { ...input, idempotencyKey: randomUUID(), ifMatch: await hr.revision(employee) };
        expect(await json(await hr.request('POST', path, fresh), status)).toMatchObject({ error: { code } });
      }
      expect(await snapshot()).toEqual(before);
    }
  }

  await hr.configure('province', true);
  await denied(403, 'FORBIDDEN');
  for (const adjacent of ['place', 'nativeRegionCode'] as const) {
    await hr.configure(adjacent);
    const recordFields = await editableFields(employment.code);
    const profileFields = await editableFields('TenantBase.EmployeeInformation');
    expect(recordFields).not.toContain(placeField);
    expect(recordFields.includes('place')).toBe(adjacent === 'place');
    expect(profileFields.includes('nativeRegionCode')).toBe(adjacent === 'nativeRegionCode');
    await denied(403, 'FORBIDDEN', true);
  }
  await hr.configure('province');
  const beforeScope = await snapshot();
  expect(await json(await hr.request('POST', path, cleared.input))).toMatchObject({
    items: [{ record: { fields: { placeRegionCode: null } } }],
  });
  expect(await snapshot()).toEqual(beforeScope);
  await hr.scope([f.outside], 1);
  await denied(404, 'NOT_FOUND');
});

it('AC-HA-F605-02 真实范围收缩与跨租户重放拒绝，原写入和两租户成功副作用不变', async () => {
  const { db } = database();
  const f = await setupTenant(db);
  const user = await addMember(f.world, 'f605-replay');
  const hr = await setupHr(f, user.id);
  await hr.configure('province');
  const path = `${base}/records/${f.start.id}`;
  const input = {
    ifMatch: f.start.revision,
    idempotencyKey: randomUUID(),
    body: { fields: { placeRegionCode: province } },
  };
  const saved = await json<EmploymentBusiness>(await hr.request('PATCH', path, input));
  expect(saved.record?.fields).toHaveProperty(placeField, province);
  const before = await effects(db, f.admin.tenant);
  const different = { ...input, body: { fields: { placeRegionCode: null } } };
  expect(await json(await hr.request('PATCH', path, different), 409)).toMatchObject({
    error: { code: 'IDEMPOTENCY_CONFLICT' },
  });
  expect(await json(await hr.request('PATCH', path, input))).toEqual(saved);
  expect(await effects(db, f.admin.tenant)).toEqual(before);

  await hr.configure('province', true);
  const beforeRevoke = await effects(db, f.admin.tenant);
  expect(await json(await hr.request('PATCH', path, input), 403)).toMatchObject({ error: { code: 'FORBIDDEN' } });
  expect(await effects(db, f.admin.tenant)).toEqual(beforeRevoke);
  await hr.configure('province');
  await hr.scope([f.outside], 1);
  const beforeScope = await effects(db, f.admin.tenant);
  expect(await json(await hr.request('PATCH', path, input), 404)).toMatchObject({ error: { code: 'NOT_FOUND' } });
  expect(await effects(db, f.admin.tenant)).toEqual(beforeScope);
  await hr.scope([f.inside], 2);
  const sourceBeforeCrossTenant = await effects(db, f.admin.tenant);
  expect(await json(await hr.request('PATCH', path, input))).toEqual(saved);

  const other = await setupTenant(db);
  await grantMembership(db, { tenantId: other.admin.tenant, userId: user.id, expectedRevision: 0 }, cmd());
  const otherHr = await setupHr(other, user.id);
  await otherHr.configure('province');
  const localPath = `${base}/records/${other.start.id}`;
  expect(
    await json(
      await otherHr.request('PATCH', localPath, {
        ...input,
        idempotencyKey: randomUUID(),
        ifMatch: other.start.revision,
      }),
    ),
  ).toMatchObject({ record: { id: other.start.id, fields: { placeRegionCode: province } } });
  const beforeCrossTenant = await effects(db, other.admin.tenant);
  expect(await json(await otherHr.request('PATCH', path, input), 404)).toMatchObject({ error: { code: 'NOT_FOUND' } });
  expect(await effects(db, other.admin.tenant)).toEqual(beforeCrossTenant);
  expect(await effects(db, f.admin.tenant)).toEqual(sourceBeforeCrossTenant);
  expect(await json(await f.api.request('GET', path, f.admin))).toMatchObject({
    fields: { placeRegionCode: province },
  });
});

it('AC-HA-F605-02 撤查看权裁剪同一记录的详情、两个列表、命令回执、审批及审计', async () => {
  const { db } = database();
  const f = await setupTenant(db);
  const reviewer = await memberWithAdminRole(f.world, 'audit_admin', 'f605-review-account');
  expect(reviewer.user.email).toBeTruthy();
  await f.hire('合成在职审批员', { employType: 'internal' }, reviewer.user.email!);
  const hr = await setupHr(f, reviewer.user.id);
  await hr.configure('province');
  const record = `${base}/records/${f.start.id}`;
  const business = `${base}/employees/${f.employee.id}/businesses`;
  const processBase = '/api/tenant/approval/processes';
  const audit = auditApi(db, clock, { authorize: undefined });

  const edited = await json<EmploymentBusiness>(
    await hr.request('PATCH', record, {
      ifMatch: f.start.revision,
      body: { fields: { place: '合成曾用地点', placeRegionCode: province } },
    }),
  );
  const command = {
    ifMatch: edited.revision,
    idempotencyKey: randomUUID(),
    body: { fields: { place: '合成当前地点' } },
  };
  const first = await json<EmploymentBusiness>(await hr.request('PATCH', record, command));
  expect(first.record?.fields).toMatchObject({ place: '合成当前地点', placeRegionCode: province });

  const process = await json<{ id: string; revision: number }>(
    await f.api.request('POST', processBase, {
      ...f.admin,
      ifMatch: 0,
      body: {
        code: 'F605_REGION_REVIEW',
        name: '合成省份审批',
        approvalType: 'transfer',
        priority: 0,
        isFallback: false,
        exceptionAdminUserId: reviewer.user.id,
        conditions: { items: [{ no: 1, field: 'processCode', operator: 'eq', value: 'TransferProcessNew' }] },
        nodes: [
          {
            key: 'review',
            name: '合成审批',
            approver: { type: 'specified', value: reviewer.user.id },
            formFields: ['effectiveDate', 'departmentId', 'place', placeField],
          },
        ],
      },
    }),
    201,
  );
  await json(
    await f.api.request('POST', `${processBase}/${process.id}/publish`, { ...f.admin, ifMatch: process.revision }),
  );
  const application = await json<EmploymentBusiness>(
    await f.api.request('POST', business, {
      ...f.admin,
      ifMatch: first.employeeRevision,
      body: {
        kind: 'transfer',
        mode: 'application',
        effectiveDate: '2026-11-01',
        fields: { departmentId: f.inside, place: '合成申请地点', placeRegionCode: municipality },
      },
    }),
    201,
  );
  await json(
    await f.api.request('POST', `${base}/businesses/${application.id}/submit`, {
      ...f.admin,
      ifMatch: application.revision,
      body: {},
    }),
  );
  const instances = await json<{ items: { id: string }[] }>(
    await f.api.request('GET', `/api/tenant/approval/instances?role=initiated&businessId=${application.id}`, f.admin),
  );
  expect(instances.items).toHaveLength(1);
  const approval = () =>
    hr
      .request('GET', `/api/tenant/approval/instances/${instances.items[0]!.id}`)
      .then((r) => json<{ id: string; businessId: string; form: { values: object; originals: object } }>(r));
  const listed = async (path: string) => {
    const page = await json<{ items: EmploymentRecord[] }>(await hr.request('GET', path));
    const item = page.items.find(({ id }) => id === f.start.id);
    expect(item, path).toBeDefined();
    return item!;
  };
  const employeeList = `${base}/employees/${f.employee.id}/records`;
  const globalList = `${base}/records`;
  const auditPage = () =>
    audit.dataChanges(hr.as, { objectType: 'employment-record', objectId: f.start.id, limit: '100' });
  const auditRows = (await auditPage()).items.filter((row) =>
    row.changes.some(({ field, from, to }) => field === placeField && from === municipality && to === province),
  );
  expect(auditRows).toHaveLength(1);
  const beforeAudit = auditRows[0]!;
  const beforeAuditDetail = await audit.dataChange(hr.as, beforeAudit.id);
  expect(beforeAuditDetail.changes).toEqual(beforeAudit.changes);
  expect(beforeAudit.changes).toContainEqual(
    expect.objectContaining({ field: 'place', from: '合成原地点', to: '合成曾用地点' }),
  );
  const beforeDetail = await json<EmploymentRecord>(await hr.request('GET', record));
  expect(beforeDetail).toMatchObject({ id: f.start.id, fields: { placeRegionCode: province } });
  expect(beforeDetail.fields.place).toBe('合成当前地点');
  const listPaths = [employeeList, globalList];
  const beforeLists = [];
  for (const path of listPaths) {
    const item = await listed(path);
    expect(item.fields).toHaveProperty(placeField, province);
    beforeLists.push(item.fields);
  }
  const beforeApproval = await approval();
  expect(beforeApproval).toMatchObject({
    businessId: application.id,
    form: {
      values: { place: '合成申请地点', placeRegionCode: municipality },
      originals: { placeRegionCode: province },
    },
  });

  const omitProvince = (fields: object | undefined) =>
    Object.fromEntries(Object.entries(fields ?? {}).filter(([field]) => field !== placeField));
  await hr.configure('hidden');
  const before = await effects(db, f.admin.tenant);
  const replay = await json<EmploymentBusiness>(await hr.request('PATCH', record, command));
  expect(replay.record?.fields).toEqual(omitProvince(first.record?.fields));
  expect(JSON.stringify(replay)).not.toContain(placeField);
  const detail = await json<EmploymentRecord>(await hr.request('GET', record));
  expect(detail.fields).toEqual(omitProvince(beforeDetail.fields));
  expect(detail.fields.place).toBe('合成当前地点');
  expect(JSON.stringify(detail)).not.toContain(placeField);
  for (const [index, path] of listPaths.entries()) {
    const item = await listed(path);
    expect(item.fields, path).toEqual(omitProvince(beforeLists[index]));
    expect(JSON.stringify(item), path).not.toContain(placeField);
  }
  const afterApproval = await approval();
  expect(afterApproval.id).toBe(beforeApproval.id);
  expect(afterApproval.form.values).toEqual(omitProvince(beforeApproval.form.values));
  expect(afterApproval.form.originals).toEqual(omitProvince(beforeApproval.form.originals));
  expect(JSON.stringify(afterApproval)).not.toContain(placeField);
  const afterAudit = (await auditPage()).items.find(({ id }) => id === beforeAudit.id);
  const afterAuditDetail = await audit.dataChange(hr.as, beforeAudit.id);
  const visibleChanges = beforeAudit.changes.filter(({ field }) => field !== placeField);
  for (const row of [afterAudit, afterAuditDetail]) {
    expect(row?.changes).toEqual(visibleChanges);
    expect(JSON.stringify(row)).not.toContain(placeField);
    expect(JSON.stringify(row?.changes)).not.toContain(province);
  }
  expect(await effects(db, f.admin.tenant)).toEqual(before);
});
