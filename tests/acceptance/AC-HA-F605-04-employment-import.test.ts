import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { EMP_TODAY, employmentSession, type Employee, type EmploymentRecord } from './AC-EMP-support.js';
import { importOperator } from './support/exit-import-operator.js';
import { tenantApi, type RequestOptions } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
async function fixture(label: string) {
  const session = await employmentSession(database().db, label);
  const employee = await session.employee(label, `${label}_${uniqueSuffix()}`);
  const org = await session.org(`${label}_部门`, { establishedOn: '2026-01-01' });
  const hired = await session.business(
    employee.id,
    {
      kind: 'hire',
      mode: 'direct',
      effectiveDate: '2026-09-01',
      fields: { employType: 'internal', departmentId: org.id, place: `${label}_地点` },
    },
    employee.revision,
  );
  return { session, employee, hired };
}

const adjustment = (effectiveDate: string, fields: object) => ({
  operation: 'create',
  business: { kind: 'transfer', mode: 'direct', effectiveDate, fields },
});

it('AC-HA-F605-04 预演和实际导入接受省份文本；规整、空白省略、显式清空与重放', async () => {
  const { session, employee, hired } = await fixture('ZZ_F605P3_Import');
  const { db } = database();
  const operator = await importOperator({ db, session }, {}, { prefix: 'ZZ_F605P3_Import' });
  const api = tenantApi(db, { authorize: undefined, clock: () => new Date(`${EMP_TODAY}T01:00:00Z`) });
  const request = (method: string, path: string, options?: RequestOptions) =>
    api.request(method, `/api/tenant/employment${path}`, {
      ...options,
      tenant: session.tenant.id,
      user: operator.userId,
    });
  const employeePath = `/employees/${employee.id}`;
  const path = `${employeePath}/import`;
  const read = async <T>(path: string) => {
    const response = await request('GET', path);
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as T;
  };
  const readRecords = async () => (await read<{ items: EmploymentRecord[] }>(`${employeePath}/records`)).items;
  const body = {
    items: [
      adjustment('2026-09-12', { placeRegionCode: ' 440000 ', place: 'ZZ_F605P3_旧文本' }),
      adjustment('2026-09-13', { placeRegionCode: '  ' }),
      adjustment('2026-09-14', { placeRegionCode: null }),
    ],
  };
  const before = await readRecords();
  const preview = await request('POST', `${path}/forward-update-preview`, { body });
  expect(preview.status, await preview.clone().text()).toBe(200);
  expect(await preview.json()).toMatchObject({ items: [{}, {}, {}] });
  expect(await readRecords()).toEqual(before);

  const options = { ifMatch: hired.employeeRevision, idempotencyKey: randomUUID(), body };
  const imported = await request('POST', path, options);
  expect(imported.status, await imported.clone().text()).toBe(200);
  const first = await imported.json();
  const records = await readRecords();
  expect(records).toHaveLength(before.length + 3);
  for (const [effectiveDate, placeRegionCode] of [
    ['2026-09-12', '440000'],
    ['2026-09-13', '440000'],
    ['2026-09-14', null],
  ] as const) {
    expect(records.find((record) => record.effectiveDate === effectiveDate)?.fields).toMatchObject({
      placeRegionCode,
      place: 'ZZ_F605P3_旧文本',
    });
  }
  const revision = (await read<Employee>(employeePath)).revision;
  const replay = await request('POST', path, options);
  expect(replay.status, await replay.clone().text()).toBe(200);
  expect(await replay.json()).toEqual(first);
  expect(await readRecords()).toEqual(records);
  expect((await read<Employee>(employeePath)).revision).toBe(revision);
});

it.each([
  ['440100', 'REGION_NOT_PROVINCE'],
  ['999999', 'REGION_CODE_NOT_FOUND'],
  [440000, 'REGION_CODE_INVALID'],
  [{ code: '440000', name: 'ZZ_F605P3_伪造候选' }, 'REGION_CODE_INVALID'],
] as const)('AC-HA-F605-04 拒绝非省级或伪造候选 %j；整批零业务写入', async (value, reason) => {
  const { session, employee, hired } = await fixture('ZZ_F605P3_Invalid');
  const path = `/employees/${employee.id}/import`;
  const body = {
    items: [
      adjustment('2026-09-10', { placeRegionCode: '110000' }),
      { operation: 'edit', id: hired.id, revision: hired.revision, patch: { fields: { placeRegionCode: value } } },
    ],
  };
  const snapshot = async () => ({
    records: await session.records(employee.id),
    employee: await session.getEmployee(employee.id),
  });
  const before = await snapshot();
  for (const route of [`${path}/forward-update-preview`, path]) {
    const res = await session.request('POST', route, { ifMatch: hired.employeeRevision, body });
    expect(res.status, await res.clone().text()).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: 'VALIDATION_FAILED', details: { index: 1, field: 'placeRegionCode', reason } },
    });
    expect(await snapshot()).toEqual(before);
  }
});
