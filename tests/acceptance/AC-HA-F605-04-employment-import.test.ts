import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { employmentSession } from './AC-EMP-support.js';

const database = useTestDb();
async function fixture(label: string) {
  const session = await employmentSession(database().db, label);
  const employee = await session.employee(label, `${label}_${randomUUID().slice(0, 8)}`);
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
  const path = `/employees/${employee.id}/import`;
  const body = {
    items: [
      adjustment('2026-09-12', { placeRegionCode: ' 440000 ', place: 'ZZ_F605P3_旧文本' }),
      adjustment('2026-09-13', { placeRegionCode: '  ' }),
      adjustment('2026-09-14', { placeRegionCode: null }),
    ],
  };
  const before = await session.records(employee.id);
  const preview = await session.request('POST', `${path}/forward-update-preview`, { body });
  expect(preview.status, await preview.clone().text()).toBe(200);
  expect(await preview.json()).toMatchObject({ items: [{}, {}, {}] });
  expect(await session.records(employee.id)).toEqual(before);

  const options = { ifMatch: hired.employeeRevision, idempotencyKey: randomUUID(), body };
  const imported = await session.request('POST', path, options);
  expect(imported.status, await imported.clone().text()).toBe(200);
  const first = await imported.json();
  const records = await session.records(employee.id);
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
  const revision = (await session.getEmployee(employee.id)).revision;
  const replay = await session.request('POST', path, options);
  expect(replay.status, await replay.clone().text()).toBe(200);
  expect(await replay.json()).toEqual(first);
  expect(await session.records(employee.id)).toEqual(records);
  expect((await session.getEmployee(employee.id)).revision).toBe(revision);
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
