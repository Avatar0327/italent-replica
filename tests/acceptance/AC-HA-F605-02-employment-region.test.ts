import { randomUUID } from 'node:crypto';
import { sql, withTenant, type Db } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { pgErrorCode, useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import {
  employmentSession,
  withLoginEmail,
  type EmploymentBusiness,
  type EmploymentSession,
} from './AC-EMP-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';
import { resultRows } from './AC-ORG-support.js';
import {
  addMember,
  createProfile,
  grant,
  makeGrantable,
  seedPermissionWorld,
  setObjectPermission,
} from './AC-PRM-support.js';
import { tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();
const province = '440000';
const municipality = '110000';

async function json<T = Record<string, unknown>>(response: Response, status: number): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return (await response.json()) as T;
}

async function hire(s: EmploymentSession, region?: string, date = '2026-01-01') {
  const employee = await s.employee();
  const response = await s.request('POST', `/employees/${employee.id}/businesses`, {
    ifMatch: employee.revision,
    body: withLoginEmail(employee.id, {
      kind: 'hire',
      mode: 'direct',
      effectiveDate: date,
      ...(region === undefined ? {} : { fields: { placeRegionCode: region, place: '合成工作地点' } }),
    }),
  });
  return { employee, hire: await json<EmploymentBusiness>(response, 201) };
}

function effects(db: Db, tenantId: string) {
  return withTenant(db, tenantId, async (tx) =>
    resultRows(
      await tx.execute(sql`
      SELECT (SELECT count(*) FROM employment_payload_versions) AS versions,
        (SELECT count(*) FROM employment_records) AS records,
        (SELECT count(*) FROM employment_state_events) AS states,
        (SELECT count(*) FROM audit_events) AS audits,
        (SELECT count(*) FROM employment_outbox) AS outbox,
        (SELECT count(*) FROM command_ledger WHERE response_status BETWEEN 200 AND 299) AS succeeded
    `),
    ),
  );
}

describe('AC-HA-F605-02 任职工作地省份', () => {
  it('原任职沿用省份，补正可清空，重聘不继承另一周期', async () => {
    const { db } = testDb();
    const s = await employmentSession(db, 'f605-region-cycles');
    const first = await hire(s, province, '2025-01-01');
    const adjustment = await s.business(
      first.employee.id,
      {
        kind: 'org_adjustment',
        mode: 'direct',
        effectiveDate: '2025-02-01',
        fields: { remarks: '合成沿用' },
      },
      first.hire.employeeRevision,
    );
    expect(adjustment.record?.fields).toMatchObject({ placeRegionCode: province, place: '合成工作地点' });
    const corrected = await json<EmploymentBusiness>(
      await s.request('PATCH', `/records/${adjustment.id}`, {
        ifMatch: adjustment.revision,
        body: { fields: { placeRegionCode: null } },
      }),
      200,
    );
    expect(corrected.record?.fields).toHaveProperty('placeRegionCode', null);
    expect((await s.record(adjustment.id, '2025-02-10')).fields).toHaveProperty('placeRegionCode', null);
    const beforeStale = await effects(db, s.tenant.id);
    const stale = await s.request('PATCH', `/records/${adjustment.id}`, {
      ifMatch: adjustment.revision,
      body: { fields: { placeRegionCode: municipality } },
    });
    expect(await json(stale, 409)).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
    expect(await effects(db, s.tenant.id)).toEqual(beforeStale);
    const second = await s.business(
      first.employee.id,
      {
        kind: 'org_adjustment',
        mode: 'direct',
        effectiveDate: '2025-03-01',
        fields: { placeRegionCode: municipality },
      },
      corrected.employeeRevision,
    );
    const left = await s.business(
      first.employee.id,
      {
        kind: 'leave',
        mode: 'direct',
        lastWorkDate: '2025-07-01',
      },
      second.employeeRevision,
    );
    expect(left.record?.fields).toHaveProperty('placeRegionCode', municipality);
    const rehire = await s.business(
      first.employee.id,
      {
        kind: 'rehire',
        mode: 'direct',
        effectiveDate: '2026-01-01',
      },
      left.employeeRevision,
    );
    for (const [day, id, value] of [
      ['2025-01-10', first.hire.id, province],
      ['2025-02-10', adjustment.id, null],
      ['2025-06-10', second.id, municipality],
      ['2026-01-10', rehire.id, null],
    ] as const) {
      expect((await s.records(first.employee.id, day)).find((record) => record.isCurrent)).toMatchObject({
        id,
        fields: { placeRegionCode: value },
      });
    }
    const removed = await s.business(
      first.employee.id,
      {
        kind: 'org_adjustment',
        mode: 'direct',
        effectiveDate: '2026-02-01',
        fields: { placeRegionCode: province },
      },
      rehire.employeeRevision,
    );
    await json(await s.request('DELETE', `/records/${removed.id}`, { ifMatch: removed.revision }), 200);
    expect((await s.records(first.employee.id, '2026-02-10')).find((record) => record.isCurrent)).toMatchObject({
      id: rehire.id,
      fields: { placeRegionCode: null },
    });
    await withTenant(db, s.tenant.id, async (tx) => {
      expect(
        resultRows(await tx.execute(sql`SELECT place_region_code FROM employment_records WHERE id=${adjustment.id}`)),
      ).toEqual([{ place_region_code: province }]);
      expect(
        resultRows(
          await tx.execute(sql`SELECT value FROM employment_field_origins
        WHERE business_id=${adjustment.id} AND field_code='preset:placeRegionCode' AND origin_kind='hr-record'`),
        ),
      ).toEqual([{ value: null }]);
      expect(
        resultRows(
          await tx.execute(sql`SELECT before,after FROM audit_events
        WHERE object_id=${adjustment.id} AND action='employment.record.edit'`),
        ),
      ).toEqual([
        {
          before: expect.objectContaining({ placeRegionCode: province }),
          after: expect.objectContaining({ placeRegionCode: null }),
        },
      ]);
    });
  });

  it.each([
    [440000, 'REGION_CODE_INVALID'],
    ['440100', 'REGION_NOT_PROVINCE'],
    ['999999', 'REGION_CODE_NOT_FOUND'],
  ])('拒绝 %s 并回滚任职、审计与台账', async (value, reason) => {
    const { db } = testDb();
    const s = await employmentSession(db, `f605-bad-${reason}`);
    const employee = await s.employee();
    const before = await effects(db, s.tenant.id);
    const response = await s.request('POST', `/employees/${employee.id}/businesses`, {
      ifMatch: employee.revision,
      body: withLoginEmail(employee.id, {
        kind: 'hire',
        mode: 'direct',
        effectiveDate: '2026-01-01',
        fields: { placeRegionCode: value },
      }),
    });
    expect(await json(response, 400)).toMatchObject({
      error: { code: 'VALIDATION_FAILED', details: { field: 'placeRegionCode', reason } },
    });
    expect(await effects(db, s.tenant.id)).toEqual(before);
    expect(await s.getEmployee(employee.id)).toMatchObject({ revision: employee.revision, status: 'pending' });
  });

  it('待生效申请可以确认省份，原时间轴直到生效才换段', async () => {
    const { db } = testDb();
    const w = await activationWorld(db, 'f605-region-activation');
    const { employee } = await w.hired();
    const future = await w.apply(employee.id, '2026-10-15', { departmentId: w.to.id, placeRegionCode: municipality });
    const approval = await w.approve(future, '2026-10-01T02:00:00Z');
    expect(approval).toMatchObject({ status: 'approved', fields: { placeRegionCode: municipality }, record: null });
    expect(
      (await w.session.records(employee.id, '2026-10-15')).find((record) => record.isCurrent)?.fields,
    ).toHaveProperty('placeRegionCode', null);
    await w.runScheduler('2026-10-15T01:00:00Z');
    expect((await w.session.records(employee.id, '2026-10-15')).find((record) => record.isCurrent)).toMatchObject({
      id: future.id,
      fields: { placeRegionCode: municipality },
    });
  });

  it('前向预览与确认更新同周期未覆盖载荷，编辑申请的显式空值成为传播断点', async () => {
    const { db } = testDb();
    const s = await employmentSession(db, 'f605-region-forward');
    const department = await s.org('合成调入部门');
    const first = await hire(s, province);
    const path = `/employees/${first.employee.id}/businesses`;
    const early = await s.business(
      first.employee.id,
      {
        kind: 'org_adjustment',
        mode: 'direct',
        effectiveDate: '2026-11-01',
      },
      first.hire.employeeRevision,
    );
    const later = await json<EmploymentBusiness>(
      await s.request('POST', path, {
        ifMatch: early.employeeRevision,
        body: {
          kind: 'transfer',
          mode: 'application',
          effectiveDate: '2026-12-01',
          fields: { departmentId: department.id, placeRegionCode: null },
        },
      }),
      201,
    );
    const edit = await json<{ revision: number; fields: object }>(
      await s.request('PATCH', `/businesses/${later.id}`, {
        ifMatch: later.revision,
        body: { fields: { remarks: '合成改动' } },
      }),
      200,
    );
    expect(edit.fields).toMatchObject({ placeRegionCode: null, remarks: '合成改动' });
    const proposed = {
      kind: 'org_adjustment',
      mode: 'direct',
      effectiveDate: '2026-09-15',
      fields: { placeRegionCode: municipality },
    };
    const preview = await json<{ changes: { businessId: string; fields: unknown[] }[] }>(
      await s.request('POST', `/employees/${first.employee.id}/forward-update-preview`, { body: proposed }),
      200,
    );
    expect(preview.changes).toContainEqual(
      expect.objectContaining({
        businessId: early.id,
        fields: expect.arrayContaining([{ field: 'placeRegionCode', before: province, after: municipality }]),
      }),
    );
    expect(preview.changes.map((item) => item.businessId)).not.toContain(later.id);
    const current = await s.getEmployee(first.employee.id);
    await json(await s.request('POST', path, { ifMatch: current.revision, body: proposed }), 201);
    expect(await json(await s.request('GET', `/businesses/${early.id}`), 200)).toMatchObject({
      fields: { placeRegionCode: municipality },
    });
    expect(await json(await s.request('GET', `/businesses/${later.id}`), 200)).toMatchObject({
      fields: { placeRegionCode: null },
    });
  });

  it('同键回执按当前字段授权裁剪，撤编辑权和跨租户重放均拒绝', async () => {
    const { db } = testDb();
    const seed = await seedPermissionWorld(db);
    const clock = () => new Date('2026-10-01T01:00:00Z');
    const api = tenantApi(db, { authorize: undefined, clock });
    const setup = tenantApi(db, { clock });
    const base = '/api/tenant/employment';
    const employee = await json<{ id: string; revision: number }>(
      await setup.request('POST', `${base}/employees`, {
        ...seed.asAdmin,
        ifMatch: 0,
        body: { code: `F605_${randomUUID()}`, name: '合成重放员工' },
      }),
      201,
    );
    const business = await json<EmploymentBusiness>(
      await setup.request('POST', `${base}/employees/${employee.id}/businesses`, {
        ...seed.asAdmin,
        ifMatch: employee.revision,
        body: withLoginEmail(employee.id, {
          kind: 'hire',
          mode: 'direct',
          effectiveDate: '2026-01-01',
          fields: { placeRegionCode: province },
        }),
      }),
      201,
    );
    const user = await addMember(seed, 'f605-replay');
    const profile = await createProfile(seed, 'f605-replay');
    await makeGrantable(seed, [profile.id]);
    expect((await grant(seed, user.id, profile.id)).status).toBe(201);
    const object = MODULE_OBJECTS.employmentRecord;
    const configure = async (view: boolean, edit: boolean) => {
      await json(
        await setObjectPermission(
          seed,
          profile,
          {
            dataOperations: { create: true, update: true, delete: false },
            fields: object.fields.map((field) => ({
              fieldCode: field.code,
              view: field.code !== 'placeRegionCode' || view,
              edit: !field.system && (field.code !== 'placeRegionCode' || edit),
            })),
            buttons: object.buttons.map((button) => ({ buttonCode: button.code, level: button.level })),
          },
          object.code,
        ),
        200,
      );
    };
    await configure(true, true);
    await json(
      await api.request('PUT', `/api/tenant/permission/profiles/${profile.id}/data-scopes/TenantBase`, {
        ...seed.asAdmin,
        ifMatch: 0,
        body: { targetKind: 'app', targetCode: '', seeAll: true },
      }),
      200,
    );
    const path = `${base}/records/${business.id}`;
    const request = {
      user: user.id,
      tenant: seed.tenant.id,
      ifMatch: business.revision,
      idempotencyKey: randomUUID(),
      body: { fields: { placeRegionCode: municipality } },
    };
    expect(await json(await api.request('PATCH', path, request), 200)).toMatchObject({
      record: { fields: { placeRegionCode: municipality } },
    });
    const beforeConflict = await effects(db, seed.tenant.id);
    const different = { ...request, body: { fields: { placeRegionCode: null } } };
    expect(await json(await api.request('PATCH', path, different), 409)).toMatchObject({
      error: { code: 'IDEMPOTENCY_CONFLICT' },
    });
    expect(await effects(db, seed.tenant.id)).toEqual(beforeConflict);
    const revision = (
      await json<EmploymentBusiness>(await api.request('GET', path, { user: user.id, tenant: seed.tenant.id }), 200)
    ).revision;
    const textEdit = {
      ...request,
      ifMatch: revision,
      idempotencyKey: randomUUID(),
      body: { fields: { place: '合成新地点' } },
    };
    expect(await json(await api.request('PATCH', path, textEdit), 200)).toMatchObject({
      record: { fields: { placeRegionCode: municipality, place: '合成新地点' } },
    });
    await configure(true, false);
    const beforeRevoke = await effects(db, seed.tenant.id);
    expect(await json(await api.request('PATCH', path, request), 403)).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(await effects(db, seed.tenant.id)).toEqual(beforeRevoke);
    await configure(false, false);
    const before = await effects(db, seed.tenant.id);
    const projected = await json<EmploymentBusiness>(await api.request('PATCH', path, textEdit), 200);
    expect(projected.record?.fields).not.toHaveProperty('placeRegionCode');
    expect(JSON.stringify(projected)).not.toContain(municipality);
    const detail = await json(await api.request('GET', path, { user: user.id, tenant: seed.tenant.id }), 200);
    expect(detail.fields).not.toHaveProperty('placeRegionCode');
    const deniedPreview = await api.request('POST', `${path}/forward-update-preview`, {
      user: user.id,
      tenant: seed.tenant.id,
      body: { fields: { placeRegionCode: '440100' } },
    });
    expect(await json(deniedPreview, 403)).toMatchObject({ error: { code: 'FORBIDDEN' } });
    const other = await seedPermissionWorld(db);
    expect(await json(await setup.request('PATCH', path, { ...request, ...other.asAdmin }), 404)).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    expect(await effects(db, seed.tenant.id)).toEqual(before);
  });

  it('两张任职版本表均拒绝服务外的市级编码', async () => {
    const { db } = testDb();
    const s = await employmentSession(db, 'f605-region-fk');
    const department = await s.org('合成待调入部门');
    const first = await hire(s);
    const draft = await json<EmploymentBusiness>(
      await s.request('POST', `/employees/${first.employee.id}/businesses`, {
        ifMatch: first.hire.employeeRevision,
        body: {
          kind: 'transfer',
          mode: 'application',
          effectiveDate: '2026-11-01',
          fields: { departmentId: department.id },
        },
      }),
      201,
    );
    const insertPayload = () =>
      withTenant(db, s.tenant.id, (tx) =>
        tx.execute(sql`
      INSERT INTO employment_payload_versions
      SELECT (jsonb_populate_record(NULL::employment_payload_versions,
        to_jsonb(v) || jsonb_build_object('id', ${randomUUID()}::uuid, 'version_no', v.version_no + 1,
          'previous_version_id', v.id, 'place_region_code', '440100'))).*
      FROM employment_payload_versions v WHERE v.business_id=${draft.id}
      ORDER BY v.version_no DESC LIMIT 1
    `),
      );
    const insertRecord = () =>
      withTenant(db, s.tenant.id, (tx) =>
        tx.execute(sql`
      INSERT INTO employment_records
      SELECT (jsonb_populate_record(NULL::employment_records,
        to_jsonb(r) || jsonb_build_object('id', p.business_id, 'payload_version_id', p.id,
          'start_date', p.effective_date, 'kind', p.kind, 'place_region_code', '440100'))).*
      FROM employment_records r JOIN employment_payload_versions p ON p.tenant_id=r.tenant_id
      WHERE r.id=${first.hire.id} AND p.business_id=${draft.id} ORDER BY p.version_no DESC LIMIT 1
    `),
      );
    for (const [run, table] of [
      [insertPayload, 'employment_payload_versions'],
      [insertRecord, 'employment_records'],
    ] as const) {
      await expect(run(), `${table} 必须拒绝市级工作地编码`).rejects.toSatisfy((error: unknown) => {
        const cause = (error as Error).cause as { constraint?: string; constraint_name?: string } | undefined;
        return (
          pgErrorCode(error) === '23503' && (cause?.constraint ?? cause?.constraint_name) === `${table}_place_region_fk`
        );
      });
    }
  });
});
