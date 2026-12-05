import { randomUUID } from 'node:crypto';
import { bootstrapTenantAdmin, createPermissionAuthorizer } from '@italent/api';
import { grantMembership, pgErrorCode, sql, withTenant } from '@italent/db';
import { CONTRACT_OBJECT, PERSONNEL_OBJECT } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { objectCatalog } from '../../apps/api/src/modules/permission/catalog.js';
import { rows } from '../../apps/api/src/modules/personnel/store.js';
import { installMissingSeeds } from '../../apps/api/src/seeds/index.js';
import { createBody } from '../../apps/web/src/intern/create-model.js';
import { projectFields } from '../../apps/web/src/foundation/forms/values.js';
import { fieldAccess, type ObjectPermission } from '../../apps/web/src/foundation/permission-model.js';
import { createWorld, NOW } from './AC-IN-BE-R2d4c-support.js';
import { addMember, createProfile, grant, makeGrantable, setObjectPermission } from './AC-PRM-support.js';
import { auditApi } from './AC-AUD-support.js';
import { cmd, tenantApi, type RequestOptions } from './support/tenant-api.js';

const database = useTestDb();
const field = 'nativeRegionCode';
const workplace = 'placeRegionCode';
const native = '110000';
const place = '440000';
const employees = '/api/tenant/personnel/employees';
const employment = '/api/tenant/employment';
const employmentObject = 'TenantBase.EmploymentRecord';
const permissionBase = '/api/tenant/permission';
const clock = () => NOW;

async function json<T = Record<string, unknown>>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return (await response.json()) as T;
}

async function fixture(existingUser?: string, scoped = false) {
  const { db } = database();
  const c = await createWorld(db, 'f605-profile-' + randomUUID());
  const { tenant, user: admin } = c.w.session;
  const api = tenantApi(db, { authorize: createPermissionAuthorizer(db, undefined, clock), clock });
  const asAdmin = { user: admin.id, tenant: tenant.id };
  const adminRecord = await bootstrapTenantAdmin(db, { tenantId: tenant.id, userId: admin.id }, cmd());
  const world = { db, tenant, admin, api, asAdmin, adminRecord };
  const user = existingUser ?? (await addMember(world, 'f605-profile-hr')).id;
  if (existingUser) await grantMembership(db, { tenantId: tenant.id, userId: user, expectedRevision: 0 }, cmd());
  const as = { user, tenant: tenant.id };
  const profile = await createProfile(world, 'f605-profile-hr');
  await makeGrantable(world, [profile.id]);
  await json(await grant(world, user, profile.id), 201);
  const grantObject = async (code: string, view = true, edit = true, controlled = field) => {
    const object = objectCatalog.get(code)!;
    await json(
      await setObjectPermission(
        world,
        profile,
        {
          dataOperations: { create: true, update: true, delete: false },
          fields: object.fields.map((f) => ({
            fieldCode: f.code,
            view: f.code === controlled ? view : true,
            edit: !f.system && (f.code === controlled ? edit : true),
          })),
          buttons: object.buttons.map((b) => ({ buttonCode: b.code, level: b.level })),
        },
        code,
      ),
    );
  };
  for (const code of [PERSONNEL_OBJECT, CONTRACT_OBJECT, 'TenantBase.Employee', employmentObject])
    await grantObject(code);
  const setScope = (orgId: string, revision: number) =>
    api.request('PUT', `${permissionBase}/scopes/${user}/TenantBase`, {
      ...asAdmin,
      ifMatch: revision,
      body: { kind: 'org_range', orgRanges: [{ orgId, includeDescendants: false }] },
    });
  if (scoped) await json(await setScope(c.w.org.id, 0));
  else
    await json(
      await api.request('PUT', `${permissionBase}/profiles/${profile.id}/data-scopes/TenantBase`, {
        ...asAdmin,
        ifMatch: 0,
        body: { targetKind: 'app', targetCode: '', seeAll: true },
      }),
    );

  const request = (method: string, url: string, options?: RequestOptions) =>
    api.request(method, url, { ...options, ...as });
  const patch = (id: string, revision: number, body: object, idempotencyKey?: string) =>
    request('PATCH', `${employees}/${id}`, { ifMatch: revision, body, idempotencyKey });
  const contract = { typeId: c.typeId, companyId: c.companyId, endDate: '2027-09-30' };
  const intern = (profile: object, fields: object = {}) =>
    c.hireBody({ effectiveDate: '2026-09-01', profile, contract, fields: { departmentId: c.w.org.id, ...fields } });
  const create = (body: object, ifMatch = 0, idempotencyKey?: string) =>
    request('POST', `${employment}/interns`, { body, ifMatch, idempotencyKey });
  const state = () =>
    withTenant(db, tenant.id, async (tx) =>
      rows(
        await tx.execute(sql`
    SELECT
      (SELECT count(*) FROM personnel_employee_versions) AS versions,
      (SELECT count(*) FROM employment_employees) AS employees,
      (SELECT count(*) FROM employment_records) AS records,
      (SELECT count(*) FROM contract_records) AS contracts,
      (SELECT count(*) FROM command_ledger WHERE response_status BETWEEN 200 AND 299) AS successes,
      (SELECT count(*) FROM audit_events) AS audits
    `),
      ),
    );
  return {
    db,
    c,
    as,
    patch,
    request,
    intern,
    create,
    contract,
    state,
    grantField: (view: boolean, edit: boolean) => grantObject(PERSONNEL_OBJECT, view, edit),
    grantWorkplace: (view: boolean, edit: boolean) => grantObject(employmentObject, view, edit, workplace),
    setScope,
    grantAudit: async () =>
      json(
        await api.request('POST', '/api/tenant/permission/admins', {
          ...asAdmin,
          body: { userId: user, role: 'audit_admin', grantableAdminRoles: [], grantableProfileIds: [] },
        }),
        201,
      ),
  };
}

type InternReceipt = { employeeId: string; id: string; profile: Record<string, unknown> };
type History = { items: Record<string, unknown>[] };
let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  f = await fixture();
});

it('AC-HA-F605-05 前端登记按实时授权保存、清空及回读两种省份，伪造城市或撤权不写入', async () => {
  const permission = async (object: string) =>
    json<ObjectPermission>(await f.request('GET', `/api/tenant/permission/me/objects/${object}`));
  const directory = await json<{ items: { code: string; name: string; level: number }[] }>(
    await f.request('GET', '/api/tenant/insurance/regions'),
  );
  expect(directory.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: native, name: '北京市', level: 1 }),
      expect.objectContaining({ code: place, name: '广东省', level: 1 }),
    ]),
  );
  expect(directory.items.every(({ level }) => level === 1)).toBe(true);
  const input = f.intern({}, {});
  const adapted = createBody({ [workplace]: place, [field]: native }, undefined, false);
  const { employeeId, id } = await json<InternReceipt>(
    await f.create({
      ...input,
      fields: { ...input.fields, [workplace]: (adapted.fields as Record<string, unknown>)[workplace] },
      profile: adapted.profile,
    }),
    201,
  );
  const path = `${employees}/${employeeId}`;
  const recordPath = `${employment}/records/${id}`;
  const profile = () => f.request('GET', path).then((res) => json(res));
  const record = () => f.request('GET', recordPath).then((res) => json(res));
  expect(await profile()).toHaveProperty(field, native);
  expect((await record()).fields).toHaveProperty(workplace, place);

  const original = await record();
  const employmentGrant = await permission(employmentObject);
  expect(employmentGrant.dataOperations.update).toBe(true);
  expect(fieldAccess(employmentGrant, workplace).editable).toBe(true);
  const clear = { fields: projectFields({ [workplace]: null }, [workplace]) };
  await json(await f.request('PATCH', recordPath, { ifMatch: Number(original.revision), body: clear }));
  expect((await record()).fields).toHaveProperty(workplace, null);
  expect(await profile()).toHaveProperty(field, native);

  const current = await profile();
  expect(fieldAccess(await permission(PERSONNEL_OBJECT), field).editable).toBe(true);
  expect(await json(await f.patch(employeeId, Number(current.revision), { [field]: '440100' }), 400)).toMatchObject({
    error: { code: 'VALIDATION_FAILED', details: { reason: 'REGION_NOT_PROVINCE' } },
  });
  expect(await profile()).toEqual(current);
  const other = await fixture(f.as.user);
  expect(await json(await other.patch(employeeId, Number(current.revision), { [field]: null }), 404)).toMatchObject({
    error: { code: 'NOT_FOUND' },
  });
  expect(await profile()).toEqual(current);
  try {
    await f.grantField(true, false);
    expect(fieldAccess(await permission(PERSONNEL_OBJECT), field)).toEqual({ visible: true, editable: false });
    expect(await json(await f.patch(employeeId, Number(current.revision), { [field]: null }), 403)).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
    expect(await profile()).toEqual(current);
  } finally {
    await f.grantField(true, true);
  }
  await json(await f.patch(employeeId, Number(current.revision), { [field]: null }));
  expect(await profile()).toHaveProperty(field, null);
});

it('AC-HA-F605-05 两类转正申请按真实范围和独立字段权保存、清空、回读', async () => {
  const app = await fixture(undefined, true);
  const { w } = app.c;
  await withTenant(app.db, app.as.tenant, (tx) =>
    installMissingSeeds(
      tx,
      { tenantId: app.as.tenant, actorUserId: null, now: NOW, commandId: randomUUID() },
      { modules: ['employment-probation'] },
    ),
  );
  for (const kind of ['regularization', 'intern_regularization'] as const) {
    const hr = kind === 'regularization';
    const { employee } = await w.hire('合成转正申请', hr ? 'internal' : 'intern', {
      fields: { departmentId: w.org.id, employType: hr ? 'internal' : 'intern', [workplace]: native },
      ...(hr ? { probation: true, probationMonths: 2 } : {}),
    });
    const path = `${employment}/employees/${employee.id}/businesses`;
    const create = (value: string | null, ifMatch: number) =>
      app.request('POST', path, {
        ifMatch,
        body: {
          kind,
          mode: 'application',
          effectiveDate: '2026-11-01',
          ...(hr ? { probationResult: 'normal' } : { probation: false }),
          fields: { [workplace]: value },
        },
      });
    const revision = await w.revision(employee.id);
    await app.grantWorkplace(true, false);
    expect(await json(await create(place, revision), 403)).toMatchObject({ error: { code: 'FORBIDDEN' } });
    await app.grantWorkplace(true, true);
    const draft = await json<{ id: string; revision: number }>(await create(place, revision), 201);
    const detail = `${employment}/businesses/${draft.id}`;
    const saved = await json(await app.request('GET', detail));
    expect(saved).toMatchObject({ kind, status: 'draft', fields: { [workplace]: place } });
    await app.grantWorkplace(true, false);
    const patch = () =>
      app.request('PATCH', detail, { ifMatch: draft.revision, body: { fields: { [workplace]: null } } });
    expect(await json(await patch(), 403)).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(await json(await app.request('GET', detail))).toEqual(saved);
    await app.grantWorkplace(true, true);
    await json(await patch());
    expect(await json(await app.request('GET', detail))).toMatchObject({ fields: { [workplace]: null } });
  }
  const { employee } = await w.hire('合成调出范围实习生', 'intern');
  const revision = await w.revision(employee.id);
  await json(await app.setScope(w.other.id, 1));
  const denied = await app.request('POST', `${employment}/employees/${employee.id}/businesses`, {
    ifMatch: revision,
    body: {
      kind: 'intern_regularization',
      mode: 'application',
      effectiveDate: '2026-11-01',
      fields: { [workplace]: place },
    },
  });
  expect([403, 404]).toContain(denied.status);
  expect(await w.revision(employee.id)).toBe(revision);
});

describe('AC-HA-F605-05 直接转正命令的省份字段矩阵', () => {
  let app: Awaited<ReturnType<typeof fixture>>;
  async function directFixture(scoped = false) {
    const owner = await fixture(undefined, scoped);
    await withTenant(owner.db, owner.as.tenant, (tx) =>
      installMissingSeeds(
        tx,
        { tenantId: owner.as.tenant, actorUserId: null, now: NOW, commandId: randomUUID() },
        { modules: ['employment-probation'] },
      ),
    );
    return owner;
  }
  beforeAll(async () => {
    app = await directFixture();
  });

  async function subject(kind: 'regularization' | 'intern_regularization', owner = app) {
    const { w } = owner.c;
    const hr = kind === 'regularization';
    const employType = hr ? 'internal' : 'intern';
    const { employee, hireId } = await w.hire('合成直接转正', employType, {
      fields: { departmentId: w.org.id, employType, [workplace]: native },
      ...(hr ? { probation: true, probationMonths: 2 } : {}),
    });
    const revision = await w.revision(employee.id);
    const effectiveDate = '2026-10-01';
    const item = { employeeId: employee.id, revision };
    const batch = (items: object[], mode = 'direct') =>
      owner.request('POST', employment + '/regularizations', {
        body: { mode, effectiveDate, probationResult: 'normal', items },
      });
    const submit = (value: unknown, idempotencyKey?: string) => {
      const fields = value === undefined ? {} : { fields: { [workplace]: value } };
      return hr
        ? owner.request('POST', employment + '/regularizations', {
            idempotencyKey,
            body: { mode: 'direct', effectiveDate, probationResult: 'normal', items: [{ ...item, ...fields }] },
          })
        : owner.request('POST', employment + '/interns/' + employee.id + '/regularize', {
            ifMatch: revision,
            idempotencyKey,
            body: { effectiveDate, departmentId: w.org.id, probation: false, ...fields },
          });
    };
    const records = async () =>
      json<{ items: { id: string; fields: Record<string, unknown> }[] }>(
        await owner.request('GET', employment + '/employees/' + employee.id + '/records'),
      );
    return { employee, hireId, revision, item, batch, submit, records, hr, w };
  }

  describe.each(['regularization', 'intern_regularization'] as const)('%s', (kind) => {
    it.each([place, null, undefined])('按输入 %s 落库并回读任职', async (value) => {
      const s = await subject(kind);
      const result = await json<{ id?: string; items?: { businessId: string }[] }>(
        await s.submit(value),
        s.hr ? 200 : 201,
      );
      const businessId = s.hr ? result.items?.[0]?.businessId : result.id;
      expect(businessId).toBeTruthy();
      const saved = await json(await app.request('GET', employment + '/businesses/' + businessId));
      const expected = value === undefined ? native : value;
      expect(saved).toMatchObject({ kind, status: 'effective', record: { fields: { [workplace]: expected } } });
      expect((await s.records()).items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: s.hireId, fields: expect.objectContaining({ [workplace]: native }) }),
        ]),
      );
    });

    it.each([
      ['440100', 'REGION_NOT_PROVINCE'],
      ['999999', 'REGION_CODE_NOT_FOUND'],
      [440000, 'REGION_CODE_INVALID'],
    ])('拒绝非法编码 %s', async (value, reason) => {
      const s = await subject(kind);
      expect(await json(await s.submit(value), 400)).toMatchObject({
        error: { code: 'VALIDATION_FAILED', details: { field: workplace, reason } },
      });
      expect(await s.w.revision(s.employee.id)).toBe(s.revision);
    });

    it('看全范围、旧工作地及籍贯字段权不能代替省份编辑权，撤权后重放同样拒绝', async () => {
      const s = await subject(kind);
      const idempotencyKey = randomUUID();
      try {
        await app.grantWorkplace(true, false);
        expect(await json(await s.submit(place, idempotencyKey), 403)).toMatchObject({
          error: { code: 'FORBIDDEN' },
        });
        expect(await s.w.revision(s.employee.id)).toBe(s.revision);
        await app.grantWorkplace(true, true);
        await json(await s.submit(place, idempotencyKey), s.hr ? 200 : 201);
        await app.grantWorkplace(true, false);
        expect(await json(await s.submit(place, idempotencyKey), 403)).toMatchObject({
          error: { code: 'FORBIDDEN' },
        });
      } finally {
        await app.grantWorkplace(true, true);
      }
    });
  });

  it('字段编辑权不能替代当前人员范围，撤范围后同键不能拿到回执', async () => {
    const scoped = await directFixture(true);
    const hr = await subject('regularization', scoped);
    const intern = await subject('intern_regularization', scoped);
    const key = randomUUID();
    await json(await hr.submit(place, key));
    await json(await scoped.setScope(scoped.c.w.other.id, 1));
    expect(await json(await hr.submit(place, key), 404)).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(await json(await intern.submit(place), 404)).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(await intern.w.revision(intern.employee.id)).toBe(intern.revision);
  });

  it('批量直接转正及批量申请还是严格字段白名单', async () => {
    const first = await subject('regularization');
    const second = await subject('regularization');
    const fields = { [workplace]: place };
    for (const response of [
      await first.batch([{ ...first.item, fields }, second.item]),
      await first.batch([{ ...first.item, fields }], 'application'),
      await first.batch([{ ...first.item, fields }, second.item], 'application'),
    ]) {
      expect(await json(response, 400)).toMatchObject({
        error: {
          code: 'VALIDATION_FAILED',
          details: expect.arrayContaining([
            expect.objectContaining({
              code: 'unrecognized_keys',
              keys: ['fields'],
              path: ['items', 0],
            }),
          ]),
        },
      });
    }
    expect(await first.w.revision(first.employee.id)).toBe(first.revision);
    expect(await second.w.revision(second.employee.id)).toBe(second.revision);
  });
});

it('AC-HA-F605-03 HR 首写、旧文本编辑沿用、重聘继承、显式清空，各版本保留', async () => {
  const { employeeId, id } = await json<InternReceipt>(
    await f.create(f.intern({}, { [workplace]: place, place: '合成工作地点' })),
    201,
  );
  const path = `${employees}/${employeeId}`;
  const initial = await json(await f.request('GET', path));
  expect(initial).toMatchObject({ revision: 0, [field]: null });
  const saved = await json(await f.patch(employeeId, 0, { [field]: native, registAddress: '合成旧籍贯' }));
  expect(saved).toMatchObject({ revision: 1, [field]: native, registAddress: '合成旧籍贯' });
  expect(saved).not.toHaveProperty(workplace);
  expect(saved).not.toHaveProperty('nativeRegionLevel');
  const changed = await json(await f.patch(employeeId, 1, { registAddress: '合成新籍贯' }));
  expect(changed).toMatchObject({ revision: 2, [field]: native, registAddress: '合成新籍贯' });
  const entry = await json(await f.request('GET', `${employment}/records/${id}`));
  expect(entry.fields).toMatchObject({ [workplace]: place, place: '合成工作地点' });
  expect(entry.fields).not.toHaveProperty(field);

  await f.c.w.leave(employeeId);
  const rehire = f.c.rehireBody(employeeId, { contract: f.contract, profile: { engName: 'Synthetic Rehire' } });
  const rehired = await json<InternReceipt>(await f.create(rehire, await f.c.w.revision(employeeId)), 201);
  expect(rehired.employeeId).toBe(employeeId);
  expect(rehired.profile).toMatchObject({ [field]: native, engName: 'Synthetic Rehire', revision: 3 });
  expect((await json(await f.request('GET', `${employment}/records/${rehired.id}`))).fields).toHaveProperty(
    workplace,
    null,
  );
  expect(await json(await f.patch(employeeId, 3, { [field]: null }))).toMatchObject({ revision: 4, [field]: null });
  const history = await json<History>(await f.request('GET', path + '/history'));
  expect(history.items.map((row) => [row.revision, row[field]])).toEqual([
    [4, null],
    [3, native],
    [2, native],
    [1, native],
  ]);
  for (const row of history.items) {
    expect(row).not.toHaveProperty('nativeRegionLevel');
    expect(row).not.toHaveProperty(workplace);
  }
  const list = await json<History>(await f.request('GET', employees));
  expect(list.items.some((row) => row.id === employeeId)).toBe(true);
  for (const row of list.items) expect(row).not.toHaveProperty(field);
});

it('AC-HA-F605-03 非法省份和错误归属均拒绝，档案版本与实习一体事务不变', async () => {
  const { employeeId } = await json<InternReceipt>(await f.create(f.intern({})), 201);
  const before = await f.state();
  for (const [value, reason] of [
    [440000, 'REGION_CODE_INVALID'],
    ['', 'REGION_CODE_INVALID'],
    [' 广东省 ', 'REGION_CODE_INVALID'],
    ['440000.0', 'REGION_CODE_INVALID'],
    ['440000 ', 'REGION_CODE_INVALID'],
    ['９９９９９９', 'REGION_CODE_INVALID'],
    ['999999', 'REGION_CODE_NOT_FOUND'],
    ['440100', 'REGION_NOT_PROVINCE'],
  ] as const) {
    for (const response of [
      await f.patch(employeeId, 0, { [field]: value }),
      await f.create(f.intern({ [field]: value })),
    ]) {
      expect(await json(response, 400)).toMatchObject({
        error: { code: 'VALIDATION_FAILED', details: { field, reason } },
      });
    }
  }
  for (const response of [
    await f.patch(employeeId, 0, { [workplace]: place }),
    await f.patch(employeeId, 0, { nativeRegionLevel: 2 }),
    await f.create(f.intern({ [workplace]: place })),
    await f.create(f.intern({}, { [field]: native })),
  ]) {
    expect(await json(response, 400)).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
  }
  expect(await f.state()).toEqual(before);
});

it('AC-HA-F605-03 撤字段权后同一人员详情、历史、实习回执、档案回执与审计均不披露', async () => {
  // 实习重放用省份以外的写字段，撤籍贯权限后命令仍可重放，但必须裁掉旧回执。
  const first = await json<InternReceipt>(await f.create(f.intern({ [field]: native })), 201);
  expect(first.profile).toHaveProperty(field, native);
  await f.c.w.leave(first.employeeId);
  const body = f.c.rehireBody(first.employeeId, { contract: f.contract, profile: { engName: 'Synthetic Receipt' } });
  const rev = await f.c.w.revision(first.employeeId);
  const internKey = randomUUID();
  const second = await json<InternReceipt>(await f.create(body, rev, internKey), 201);
  expect(second.profile).toHaveProperty(field, native);
  const path = `${employees}/${first.employeeId}`;
  const patchKey = randomUUID();
  const patch = () => f.patch(first.employeeId, 2, { registAddress: '合成旧文本权限仍在' }, patchKey);
  expect(await json(await patch())).toHaveProperty(field, native);
  expect(await json(await f.request('GET', path))).toHaveProperty(field, native);
  const history = async () => json<History>(await f.request('GET', path + '/history'));
  expect((await history()).items.map((row) => row[field])).toEqual([native, native, native]);
  await f.grantAudit();
  const audit = auditApi(f.db, clock, { authorize: undefined });
  const auditPage = () => audit.dataChanges(f.as, { objectId: first.employeeId, limit: '100' });
  const auditRow = (await auditPage()).items.find((row) => row.changes.some((change) => change.field === field));
  expect(auditRow?.changes).toContainEqual(expect.objectContaining({ field, from: null, to: native }));
  const stored = () =>
    withTenant(f.db, f.as.tenant, async (tx) =>
      rows(
        await tx.execute(sql`SELECT before, after FROM audit_events WHERE object_type=${PERSONNEL_OBJECT}
      AND object_id=${first.employeeId} AND (after ? ${field} OR before ? ${field})`),
      ),
    );
  expect(await stored()).toEqual([expect.objectContaining({ after: expect.objectContaining({ [field]: native }) })]);

  await f.grantField(false, false);
  try {
    const before = await f.state();
    const replay = await json<InternReceipt>(await f.create(body, rev, internKey), 201);
    expect(replay.id).toBe(second.id);
    expect(replay.profile).toHaveProperty('engName', 'Synthetic Receipt');
    expect(replay.profile).not.toHaveProperty(field);
    expect(await json(await patch())).not.toHaveProperty(field);
    const detail = await json(await f.request('GET', path));
    expect(detail).toHaveProperty('registAddress', '合成旧文本权限仍在');
    expect(detail).not.toHaveProperty(field);
    for (const row of (await history()).items) expect(row).not.toHaveProperty(field);
    expect(await json(await f.patch(first.employeeId, 3, { [field]: null }), 403)).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
    expect(await json(await f.create(f.intern({ [field]: native }), 0), 403)).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
    expect(JSON.stringify(await auditPage())).not.toContain(field);
    expect(JSON.stringify(await audit.dataChange(f.as, auditRow!.id))).not.toContain(field);
    expect(await f.state()).toEqual(before);
  } finally {
    await f.grantField(true, true);
  }
});

it('AC-HA-F605-03 同一 HR 有两租户字段权，异租户档案详情、历史和写入均不可达', async () => {
  const first = await json<InternReceipt>(await f.create(f.intern({ [field]: native })), 201);
  const other = await fixture(f.as.user);
  const local = await json<InternReceipt>(await other.create(other.intern({ [field]: place })), 201);
  expect(await json(await other.request('GET', `${employees}/${local.employeeId}`))).toHaveProperty(field, place);
  const before = await f.state();
  const otherBefore = await other.state();
  const path = `${employees}/${first.employeeId}`;
  for (const response of [
    await other.request('GET', path),
    await other.request('GET', path + '/history'),
    await other.patch(first.employeeId, 1, { [field]: null }),
    await other.create(other.c.rehireBody(first.employeeId, { contract: other.contract, profile: { [field]: place } })),
  ]) {
    expect(await json(response, 404)).toMatchObject({ error: { code: 'NOT_FOUND' } });
  }
  expect(await other.state()).toEqual(otherBefore);
  expect(await f.state()).toEqual(before);
});

it('AC-HA-F605-03 档案数据库约束拒绝内部写入城市、省份不存在和辅助列伪造', async () => {
  const { employeeId } = await json<InternReceipt>(await f.create(f.intern({ [field]: native })), 201);
  const before = await f.state();
  const attempt = (code: string | null, level: number) =>
    withTenant(f.db, f.as.tenant, (tx) =>
      tx.execute(sql`
      INSERT INTO personnel_employee_versions
        (tenant_id, employee_id, revision, command_id, created_by, native_region_code, native_region_level)
      VALUES (${f.as.tenant}, ${employeeId}, 2, ${randomUUID()}, ${f.as.user}, ${code}, ${level})
    `),
    );
  for (const [code, level, errorCode] of [
    ['440100', 1, '23503'],
    ['999999', 1, '23503'],
    ['440100', 2, '23514'],
    [null, 2, '23514'],
  ] as const) {
    const error = await attempt(code, level).catch((error: unknown) => error);
    expect(pgErrorCode(error)).toBe(errorCode);
  }
  expect(await f.state()).toEqual(before);
});
