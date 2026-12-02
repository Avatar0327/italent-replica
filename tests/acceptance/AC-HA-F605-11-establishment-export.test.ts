import { bootstrapTenantAdmin } from '@italent/api';
import { and, auditOperationLogs, eq, sql, withTenant } from '@italent/db';
import { HR_MOVEMENT_OBJECT, HR_MOVEMENT_REPORT_OBJECT } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, expect, it, vi } from 'vitest';
import * as audit from '../../apps/api/src/audit/record.js';
import * as schemes from '../../apps/api/src/modules/establishment/schemes.js';
import { establishmentSession } from './AC-EST-support.js';
import { MOVEMENT_BASE, MOVEMENT_TODAY, movementWorld, type MovementReport } from './AC-HA-13b-support.js';
import { parseCsv } from './AC-HA-roster-support.js';
import { addMember, BASE, createProfile, grant, makeGrantable, setObjectPermission } from './AC-PRM-support.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const reportPath = `${MOVEMENT_BASE}/reports/establishment`;
const asOf = `asOf=${MOVEMENT_TODAY}`;
const historical = `${asOf}&year=2025`;
const organizationName = '=合成,"占编组织"';
const header = ['编制对象', '本级编制', '含下级编制', '实有人员（含下级）', '预增员', '预减员', '缺编数', '执行率'];

async function ok<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return (await response.json()) as T;
}

async function setup() {
  const { db } = database();
  const w = await movementWorld(db);
  const parent = await w.org(organizationName);
  const child = await w.org('合成历史下级', parent);
  const outside = await w.org('合成范围外组织');
  const { id: schemeId } = await ok<{ id: string }>(
    await w.call('POST', '/api/tenant/establishment/schemes', {
      ifMatch: 0,
      body: {
        name: '合成只计指定序列的正式员工方案',
        periodType: 'annual',
        maintenanceMode: 'local',
        startDate: '2025-01-01',
        occupancyRanges: [{ employmentType: 'internal', conditions: { sequenceId: [w.S1.id] } }],
      },
    }),
    201,
  );
  const capacity = async (orgId: string, periodStart: string, localCapacity: number) =>
    ok<{ id: string }>(
      await w.call('POST', '/api/tenant/establishment/capacities', {
        ifMatch: 0,
        body: { orgId, schemeId, periodStart, localCapacity, strictControl: false },
      }),
      201,
    );
  const prior = await capacity(parent.id, '2025-01-01', 8);
  const current = await capacity(parent.id, '2026-01-01', 10);
  const hidden = await capacity(outside.id, '2026-01-01', 3);
  const fields = { sequenceId: w.S1.id };
  await w.hire('合成历史占编', '2025-04-01', child, fields);
  await w.hire('合成当前占编', '2026-02-01', parent, fields);
  await w.hire('合成实习不占编', '2025-04-01', parent, { ...fields, employType: 'intern' });
  await w.hire('合成序列不匹配', '2025-04-01', parent);
  await ok(
    await w.call('PATCH', `/api/tenant/org/organizations/${child.id}`, {
      ifMatch: child.revision,
      body: { effectiveDate: '2026-01-01', parents: { admin: { parentId: outside.id } }, addEmployment: false },
    }),
  );

  const other = await establishmentSession(db, 'f605-s5-other');
  const otherOrg = await other.create('其他租户编制组织');
  const otherScheme = await other.scheme();
  await other.capacity(otherOrg.id, otherScheme.id);

  const adminRecord = await bootstrapTenantAdmin(db, { tenantId: w.tenantId, userId: w.who.user }, cmd());
  const api = tenantApi(db, { authorize: undefined, clock: () => new Date(`${MOVEMENT_TODAY}T01:00:00Z`) });
  const admin = { db, tenant: w.x.session.tenant, admin: w.x.session.user, api, adminRecord, asAdmin: w.who };
  const full = await addMember(admin, 'f605-s5-full-reader');
  const reader = await addMember(admin, 'f605-s5-report-reader');
  const boardUser = await addMember(admin, 'f605-s5-board-reader');
  const profile = await createProfile(admin, 'f605-s5-report-reader');
  const boardProfile = await createProfile(admin, 'f605-s5-board-reader');
  await makeGrantable(admin, [profile.id, boardProfile.id]);
  const fullGrant = await ok<{ id: string; revision: number }>(await grant(admin, full.id, profile.id), 201);
  await ok(await grant(admin, reader.id, profile.id), 201);
  await ok(await grant(admin, boardUser.id, boardProfile.id), 201);
  const access = { dataOperations: { create: false, update: false, delete: false }, fields: [], buttons: [] };
  await ok(await setObjectPermission(admin, profile, access, HR_MOVEMENT_REPORT_OBJECT));
  await ok(await setObjectPermission(admin, boardProfile, access, HR_MOVEMENT_OBJECT));
  const list = `${HR_MOVEMENT_REPORT_OBJECT}.list`;
  const put = async (path: string, body: unknown, ifMatch = 0) =>
    ok<{ revision: number }>(await api.request('PUT', `${BASE}${path}`, { ...w.who, ifMatch, body }));
  await put(`/scope-policies/TenantBase/${HR_MOVEMENT_REPORT_OBJECT}/page/${list}`, {
    rules: [{ dimension: 'management' }],
  });
  const emptyUser = await addMember(admin, 'f605-s5-empty-reader');
  await ok(await grant(admin, emptyUser.id, profile.id), 201);
  await put(`/scopes/${reader.id}/TenantBase`, {
    kind: 'org_range',
    orgRanges: [{ orgId: parent.id, includeDescendants: false }],
  });

  const setFullScope = (orgIds: readonly string[], ifMatch: number) =>
    put(
      `/scopes/${full.id}/TenantBase`,
      { kind: 'org_range', orgRanges: orgIds.map((orgId) => ({ orgId, includeDescendants: true })) },
      ifMatch,
    );
  const fullScope = await setFullScope([parent.id, outside.id], 0);

  return {
    w,
    api,
    prior,
    current,
    hidden,
    parent,
    outside,
    schemeId,
    other,
    otherScheme,
    full,
    admin,
    profile,
    fullGrant,
    fullScope,
    setFullScope,
    reader,
    boardUser,
    emptyUser,
  };
}

let x: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  x = await setup();
}, 300_000);

const get = (path: string, user = x.full.id, tenant = x.w.tenantId) =>
  x.api.request('GET', path, { user, tenant, headers: { 'X-Source-Page': 'f605-s5' } });
const download = (query = asOf, user?: string, tenant?: string) => get(`${reportPath}/export?${query}`, user, tenant);
const page = async (query = asOf, user?: string) =>
  (await ok<MovementReport>(await get(`${reportPath}?${query}`, user))).tables![0]!;
const logs = (tenantId = x.w.tenantId) =>
  x.w.x.sqlRows(sql`SELECT actor_user_id, summary, source_page, success_count, failure_count
    FROM audit_operation_logs WHERE tenant_id=${tenantId} AND object_type=${HR_MOVEMENT_REPORT_OBJECT}
      AND object_id='establishment' AND behavior='export'`);

async function csv(response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
  expect(response.headers.get('content-disposition')).toBe(
    `attachment; filename="hr-movement-establishment-${MOVEMENT_TODAY}.csv"`,
  );
  expect(response.headers.get('cache-control')).toBe('no-store');
  const bytes = new Uint8Array(await response.arrayBuffer());
  expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  const text = new TextDecoder().decode(bytes);
  expect(text).toMatch(/\r\n$/);
  expect(text.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/);
  return parseCsv(text);
}

async function reject(response: Response, status: number, code: string) {
  expect(response.status, await response.clone().text()).toBe(status);
  expect(response.headers.get('content-disposition')).toBeNull();
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(await response.json()).toMatchObject({ error: { code } });
}

function expectProjection(report: Awaited<ReturnType<typeof page>>, file: string[][]) {
  const values = (cells: Record<string, number | null>) => report.columns.map(({ key }) => String(cells[key] ?? ''));
  expect(file).toEqual([
    ['编制对象', ...report.columns.map(({ label }) => label)],
    ...report.rows.map(({ label, cells }) => [label === organizationName ? `'${label}` : label, ...values(cells)]),
    ['合计', ...values(report.summary.cells)],
  ]);
}

it('AC-HA-F605-11 当前表按方案条件计实有，完整 CSV 与页面共用列、行及仅本级编制的合计', async () => {
  const before = await logs();
  const report = await page();
  expect(report.rows.map(({ key }) => key).sort()).toEqual([x.current.id, x.hidden.id].sort());
  expect(report.rows.find(({ key }) => key === x.current.id)?.cells).toEqual({
    localCapacity: 10,
    inclusiveCapacity: 10,
    actual: 1,
    pendingIn: 0,
    pendingOut: 0,
    vacancy: 9,
    executionRate: 0.1,
  });
  const file = await csv(await download());
  expect(file[0]).toEqual(header);
  expect(file.at(-1)).toEqual(['合计', '13', '', '', '', '', '', '']);
  expectProjection(report, file);
  expect(await csv(await download())).toEqual(file);
  expect((await logs()).slice(before.length)).toEqual(
    Array.from({ length: 2 }, () => ({
      actor_user_id: x.full.id,
      summary: '导出组织编制统计',
      source_page: 'f605-s5',
      success_count: 1,
      failure_count: 0,
    })),
  );
});

it('AC-HA-F605-11 历史年度使用年末的组织层级、编制和在职人员，文件名使用查询 asOf', async () => {
  const query = `${historical}&departmentId=${x.parent.id}`;
  const report = await page(query);
  expect(report.rows.map(({ key }) => key)).toEqual([x.prior.id]);
  expect(report.rows[0]?.cells, '2025 年末历史下级中的占编人员').toEqual({
    localCapacity: 8,
    inclusiveCapacity: 8,
    actual: 1,
    pendingIn: 0,
    pendingOut: 0,
    vacancy: 7,
    executionRate: 0.125,
  });
  const file = await csv(await download(query));
  expectProjection(report, file);
  expect(file.at(-1)).toEqual(['合计', '8', '', '', '', '', '', '']);
});

it('AC-HA-F605-11 报表范围只含指定组织，空范围 CSV 只有表头且记成功日志', async () => {
  const before = (await logs()).length;
  const report = await page(asOf, x.reader.id);
  expect(report.rows.map(({ key }) => key)).toEqual([x.current.id]);
  const file = await csv(await download(asOf, x.reader.id));
  expectProjection(report, file);
  expect(file.at(-1)).toEqual(['合计', '10', '', '', '', '', '', '']);
  expect(await csv(await download(asOf, x.emptyUser.id))).toEqual([header]);
  expect(await logs()).toHaveLength(before + 2);
});

it('AC-HA-F605-11 只有看板权时拒绝，外租户方案及伪造省份、人员和旧口径均不发文件或成功日志', async () => {
  const before = (await logs()).length;
  await ok(await get(`${MOVEMENT_BASE}?${asOf}`, x.boardUser.id));
  await reject(await download(asOf, x.boardUser.id), 403, 'FORBIDDEN');
  await reject(
    await download(`${asOf}&schemeId=${x.otherScheme.id}`, undefined, x.other.tenant.id),
    403,
    'TENANT_NOT_MEMBER',
  );
  for (const query of [
    `schemeId=${x.otherScheme.id}`,
    'occupancyBasis=analysisScope',
    'placeRegionCode=440000',
    'nativeRegionCode=110000',
    'groupBy=place',
    `employeeId=${x.w.p.base.id}`,
    'employType=internal',
    'recordStartFrom=2025-01-01&recordStartTo=2025-12-31',
    'mode=data',
    'page=1',
    'year=2025&year=2026',
    'year=',
  ]) {
    await reject(await download(`${asOf}&${query}`), 400, 'VALIDATION_FAILED');
  }
  expect(await logs()).toHaveLength(before);
  const foreignLogs = await withTenant(x.w.db, x.other.tenant.id, async (tx) =>
    tx
      .select({ id: auditOperationLogs.id })
      .from(auditOperationLogs)
      .where(
        and(
          eq(auditOperationLogs.tenantId, x.other.tenant.id),
          eq(auditOperationLogs.objectType, HR_MOVEMENT_REPORT_OBJECT),
          eq(auditOperationLogs.objectId, 'establishment'),
        ),
      ),
  );
  expect(foreignLogs).toEqual([]);
});

it('AC-HA-F605-11 编制对象的占编方案无法完整读取时拒绝退回分析范围口径', async () => {
  const before = (await logs()).length;
  const realRead = schemes.loadSchemeBatch;
  const incomplete = vi.spyOn(schemes, 'loadSchemeBatch').mockImplementationOnce(realRead).mockResolvedValueOnce([]);
  try {
    await reject(await download(), 503, 'SERVICE_UNAVAILABLE');
    expect(incomplete).toHaveBeenCalledTimes(2);
  } finally {
    incomplete.mockRestore();
  }
  expect(await logs()).toHaveLength(before);
});

it('AC-HA-F605-11 成功审计写入失败时不给附件', async () => {
  const before = (await logs()).length;
  const unavailable = vi.spyOn(audit, 'recordOperationLog').mockRejectedValueOnce(new Error('合成审计失败'));
  try {
    await reject(await download(), 500, 'INTERNAL_ERROR');
    expect(unavailable).toHaveBeenCalledTimes(1);
  } finally {
    unavailable.mockRestore();
  }
  expect(await logs()).toHaveLength(before);
});

it('AC-HA-F605-11 同一调用者下载成功后撤销报表查看权，原样重放被拒且无新日志', async () => {
  const before = (await logs()).length;
  const file = await csv(await download());
  expect(file.at(-1)).toEqual(['合计', '13', '', '', '', '', '', '']);
  const authorized = await logs();
  expect(authorized).toHaveLength(before + 1);

  await ok(
    await x.api.request('POST', `${BASE}/grants/${x.fullGrant.id}/revoke`, {
      ...x.w.who,
      ifMatch: x.fullGrant.revision,
    }),
  );
  try {
    await reject(await download(), 403, 'FORBIDDEN');
    expect(await logs()).toHaveLength(authorized.length);
  } finally {
    await ok(await grant(x.admin, x.full.id, x.profile.id), 201);
  }

  expect(await csv(await download())).toEqual(file);
  expect(await logs()).toHaveLength(authorized.length + 1);
});

async function insertExtraCapacities(orgId: string, count: number) {
  // 跳过夹具的两个年度起点，以 count 条新容量精确构造行数边界。
  await x.w.x.sqlRows(sql`WITH objects AS (
    INSERT INTO establishment_objects(tenant_id, org_id, scheme_id, period_start, period_end)
    SELECT ${x.w.tenantId}::uuid, ${orgId}::uuid, ${x.schemeId}::uuid, '2026-10-06'::date - n, '2026-12-31'
    FROM generate_series(0, ${count}::int + 1) n
    WHERE '2026-10-06'::date - n NOT IN ('2025-01-01', '2026-01-01')
    RETURNING id
  )
  INSERT INTO establishment_versions(tenant_id, object_id, version_no, start_date, local_capacity)
  SELECT ${x.w.tenantId}::uuid, id, 1, '2026-10-06', 1 FROM objects`);
}

async function expectExportLimit(response: Response) {
  expect(response.status, await response.clone().text()).toBe(422);
  expect(response.headers.get('content-disposition')).toBeNull();
  expect(await response.json()).toEqual({
    error: {
      code: 'VALIDATION_FAILED',
      message: '导出最多 10000 行，请缩小筛选范围',
      details: { reason: 'EXPORT_ROW_LIMIT', total: 10001, limit: 10000 },
    },
  });
}

it('AC-HA-F605-11 同一调用者缩范围后原样重放，JSON、CSV、合计及超限错误只反映当前范围', async () => {
  const initial = (await logs()).length;
  const full = await page();
  expect(full.rows.map(({ key }) => key).sort()).toEqual([x.current.id, x.hidden.id].sort());
  const fullFile = await csv(await download());
  expectProjection(full, fullFile);
  expect(fullFile.at(-1)).toEqual(['合计', '13', '', '', '', '', '', '']);
  expect(await logs()).toHaveLength(initial + 1);

  await insertExtraCapacities(x.outside.id, 9_998);
  await expectExportLimit(await download());
  expect(await logs()).toHaveLength(initial + 1);

  const query = `${asOf}&departmentId=${x.parent.id}`;
  const filtered = await page(query);
  expectProjection(filtered, await csv(await download(query)));

  await x.setFullScope([x.parent.id], x.fullScope.revision);
  const scoped = await page();
  expect(scoped.rows.map(({ key }) => key)).toEqual([x.current.id]);
  expect(scoped.summary.cells.localCapacity).toBe(10);
  expect(scoped).toEqual(filtered);
  const scopedFile = await csv(await download());
  expectProjection(scoped, scopedFile);
  expect(scopedFile.at(-1)).toEqual(['合计', '10', '', '', '', '', '', '']);
  expect(await logs()).toHaveLength(initial + 3);

  // 再让范围内独立超限。10,001 是授权行数，不能把范围外的 9,999 行合入错误。
  await insertExtraCapacities(x.parent.id, 9_999);
  await expectExportLimit(await download());
  expect(await logs()).toHaveLength(initial + 3);
}, 60_000);
