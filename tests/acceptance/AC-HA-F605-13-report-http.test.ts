import { bootstrapTenantAdmin } from '@italent/api';
import { HR_MOVEMENT_REPORT_OBJECT, MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, expect, it } from 'vitest';
import { initialFilters, reportOf, reportUrl, tablesOf, type ReportData } from '../../apps/web/src/hr-reports/model.js';
import { movementWorld, MOVEMENT_TODAY as asOf, type MovementWorld } from './AC-HA-13b-support.js';
import { exportLogs } from './AC-HA-F482-support.js';
import { parseCsv } from './AC-HA-roster-support.js';
import { addMember, BASE, createProfile, grant, makeGrantable, setObjectPermission } from './AC-PRM-support.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const source = MODULE_OBJECTS.employmentRecord.code;
const field = 'placeRegionCode';
const report = reportOf('outflow')!;

async function reader(w: MovementWorld, org: { id: string }) {
  const adminRecord = await bootstrapTenantAdmin(w.db, { tenantId: w.tenantId, userId: w.who.user }, cmd());
  const api = tenantApi(w.db, { authorize: undefined, clock: () => new Date(`${asOf}T01:00:00Z`) });
  const access = {
    db: w.db,
    tenant: w.x.session.tenant,
    admin: w.x.session.user,
    api,
    adminRecord,
    asAdmin: w.who,
  };
  const user = await addMember(access, 'f605-report-reader');
  const profile = await createProfile(access, 'f605-report-reader');
  await makeGrantable(access, [profile.id]);
  expect((await grant(access, user.id, profile.id)).status).toBe(201);
  async function fields(object: string, shown: string[]) {
    const response = await setObjectPermission(
      access,
      profile,
      {
        dataOperations: { create: false, update: false, delete: false },
        fields: shown.map((fieldCode) => ({ fieldCode, view: true, edit: false })),
        buttons: [],
      },
      object,
    );
    expect(response.status, await response.clone().text()).toBe(200);
  }
  await fields(HR_MOVEMENT_REPORT_OBJECT, []);
  await fields(source, [field, 'place']);
  const scope = await api.request('PUT', `${BASE}/scopes/${user.id}/TenantBase`, {
    ...w.who,
    ifMatch: 0,
    body: { kind: 'org_range', orgRanges: [{ orgId: org.id, includeDescendants: true }] },
  });
  expect(scope.status, await scope.clone().text()).toBe(200);
  return {
    get: (path: string) => api.request('GET', path, { tenant: w.tenantId, user: user.id }),
    revokeProvince: () => fields(source, ['place']),
  };
}

async function fixture() {
  const w = await movementWorld(database().db);
  const department = await w.org('合成报表验收部门');
  const other = await w.org('合成范围外部门');
  const employee = await w.hire('合成省份离职', '2026-01-01', department, { placeRegionCode: '130000' });
  await w.leave(employee.id, '2026-06-01', { type: w.T.vol, reason: w.R.dev });
  const outside = await w.hire('合成其他部门离职', '2026-01-01', other, { placeRegionCode: '310000' });
  await w.leave(outside.id, '2026-06-01');
  return { w, department, ...(await reader(w, department)) };
}
let x: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  x = await fixture();
});

async function read(path: string) {
  const response = await x.get(path);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as ReportData;
}

it('AC-HA-F605-13 当前流出两张表的授权行、表键及文件名走真实 HTTP，撤工作地权拒绝手造请求', async () => {
  const filters = { ...initialFilters('outflow', asOf), groupBy: 'place', departmentId: x.department.id };
  const data = await read(reportUrl(report, filters));
  const tables = tablesOf('outflow', data);
  expect(
    tables.map(({ key }) => key),
    '当前查询应返回原因表与省份表',
  ).toEqual(['reasons', 'places']);
  expect(tables[1]?.rows).toMatchObject([{ _label: '河北省', total: 1 }]);
  for (const table of tables) {
    const response = await x.get(reportUrl(report, { ...filters, table: table.key }, undefined, true));
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(response.headers.get('content-disposition')).toBe(
      `attachment; filename="hr-movement-outflow-${table.key}-${asOf}.csv"`,
    );
    const csv = parseCsv(await response.text());
    expect(csv[0]?.[0]).toBe(table.columns[0]?.label);
    const cells = (row: Record<string, unknown>) => table.columns.map(({ key }) => String(row[key] ?? ''));
    expect(csv.slice(1)).toEqual([...table.rows.map(cells), cells(table.summary!)]);
  }

  const previous = await exportLogs(x.w.db, x.w.tenantId, HR_MOVEMENT_REPORT_OBJECT);
  await x.revokeProvince();
  const base = reportUrl(report, initialFilters('outflow', asOf));
  const clean = await read(base);
  expect(clean).toMatchObject({ capabilities: {}, tables: [{ key: 'reasons' }, { key: 'sequences' }] });
  for (const path of [`${base}&groupBy=place`, `${report.endpoint}/export?asOf=${asOf}&groupBy=place&table=places`]) {
    const response = await x.get(path);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(response.headers.get('content-disposition')).toBeNull();
  }
  expect(await read(base)).toEqual(clean);
  expect(await exportLogs(x.w.db, x.w.tenantId, HR_MOVEMENT_REPORT_OBJECT)).toEqual(previous);
});
