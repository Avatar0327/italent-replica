import { bootstrapTenantAdmin } from '@italent/api';
import { and, auditOperationLogs, eq, sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { beforeAll, expect, it } from 'vitest';
import { AS_OF, CONTRACT_OBJECT, PERSON_OBJECT, RANGE, RECORD_OBJECT, reportsWorld } from './AC-HA-F465a-support.js';
import { XLSX_TYPE } from './AC-HA-F482-support.js';
import { parseCsv, stripBom } from './AC-HA-roster-support.js';
import {
  addMember,
  BASE as PERMISSION,
  createProfile,
  grant,
  makeGrantable,
  setObjectPermission,
  type ProfileBody,
} from './AC-PRM-support.js';
import { cmd, errorCode, seedTenantWithMember, tenantApi } from './support/tenant-api.js';
import { readXlsx } from './support/xlsx-read.js';

const database = useTestDb();
const BASE = '/api/tenant';
const ROSTER = 'TenantBase.HrRoster';
const MOVEMENT = 'TenantBase.HrMovementReport';
const STRUCTURE = 'TenantBase.HrStructureReport';
const CSV_TYPE = 'text/csv; charset=utf-8';

const REPORTS = [
  ['1.01', '在职员工花名册', ROSTER, '/hr-analysis/reports/1.01'],
  ['1.04', '实习人员花名册', ROSTER, '/hr-analysis/reports/1.04'],
  ['1.05', '外部人员花名册', ROSTER, '/hr-analysis/reports/1.05'],
  ['1.06', '合同（协议）台账', ROSTER, '/hr-analysis/reports/1.06'],
  ['1.07', '异动人员明细', ROSTER, '/hr-analysis/reports/1.07', RANGE],
  ['1.08', '在职全部人员明细', ROSTER, '/hr-analysis/reports/1.08'],
  ['1.1.01', '全部员工名册', ROSTER, '/hr-analysis/reports/1.1.01'],
  ['1.1.02', '员工任职信息', ROSTER, '/hr-analysis/reports/1.1.02'],
  ['roster', '员工花名册', ROSTER, '/hr-analysis/roster'],
  ['monthly', '各月入离职统计', MOVEMENT, '/analytics/hr-movement/reports/monthly', 'mode=data&year=2026'],
  [
    'institution',
    '各机构入离职统计',
    MOVEMENT,
    '/analytics/hr-movement/reports/institution',
    'mode=formula&year=2026&month=4',
  ],
  ['quality', '员工素质结构', STRUCTURE, '/analytics/hr-structure/reports/quality', 'mode=data&employType=all'],
] as const;

async function fixture() {
  const reports = await reportsWorld(database().db);
  const { db, tenantId } = reports;
  const { tenant, user: admin } = reports.x.session;
  const api = tenantApi(db, { authorize: undefined, clock: () => new Date(`${AS_OF}T01:00:00Z`) });
  const adminRecord = await bootstrapTenantAdmin(db, { tenantId, userId: admin.id }, cmd());
  const asAdmin = { tenant: tenantId, user: admin.id };
  const permissions = { db, tenant, admin, adminRecord, api, asAdmin };
  const reader = await addMember(permissions, 'f606-export-reader');
  const request = (path: string, requestTenant = tenantId) =>
    api.request('GET', path, { tenant: requestTenant, user: reader.id });

  const saveObject = async (
    profile: ProfileBody,
    object: string,
    fields: readonly string[] = [],
    exportButton = false,
  ) => {
    const response = await setObjectPermission(
      permissions,
      profile,
      {
        dataOperations: { create: false, update: false, delete: false },
        fields: fields.map((fieldCode) => ({ fieldCode, view: true, edit: false })),
        buttons: exportButton ? [{ buttonCode: 'export', level: 'list' }] : [],
      },
      object,
    );
    expect(response.status, await response.clone().text()).toBe(200);
  };

  const sources = await createProfile(permissions, 'f606-sources');
  const roster = await createProfile(permissions, 'f606-roster');
  const movement = await createProfile(permissions, 'f606-movement');
  const structure = await createProfile(permissions, 'f606-structure');
  const profiles: Readonly<Record<string, ProfileBody>> = {
    [ROSTER]: roster,
    [MOVEMENT]: movement,
    [STRUCTURE]: structure,
  };
  const contractNumber = (view: boolean) =>
    saveObject(sources, CONTRACT_OBJECT, view ? ['number', 'typeId', 'effectiveDate'] : ['typeId', 'effectiveDate']);
  const exportButton = (enabled: boolean) => saveObject(roster, ROSTER, [], enabled);
  await saveObject(sources, PERSON_OBJECT, ['name', 'code']);
  await saveObject(sources, RECORD_OBJECT, ['kind', 'effectiveDate']);
  await contractNumber(true);
  await exportButton(true);
  await saveObject(movement, MOVEMENT);
  await saveObject(structure, STRUCTURE);
  await makeGrantable(
    permissions,
    [sources, roster, movement, structure].map(({ id }) => id),
  );

  async function assign(profile: ProfileBody) {
    const response = await grant(permissions, reader.id, profile.id);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as { id: string; revision: number };
  }
  await assign(sources);
  const assignments = new Map<string, Awaited<ReturnType<typeof assign>>>();
  async function grantView(object: string) {
    assignments.set(object, await assign(profiles[object]!));
  }
  async function revokeView(object: string) {
    const { id, revision } = assignments.get(object)!;
    const result = await api.request('POST', `${PERMISSION}/grants/${id}/revoke`, { ...asAdmin, ifMatch: revision });
    expect(result.status, await result.clone().text()).toBe(200);
  }
  for (const object of Object.keys(profiles)) await grantView(object);

  // 显式空实体策略给具名列表策略做对照，丢掉 .list 解析就读不到正向用例的数据。
  for (const object of [PERSON_OBJECT, MOVEMENT, STRUCTURE]) {
    const base = `${PERMISSION}/scope-policies/TenantBase/${object}`;
    for (const [target, rules] of [
      [`entity/${object}`, []],
      [`page/${object}.list`, [{ dimension: 'management' }]],
    ] as const) {
      const response = await api.request('PUT', `${base}/${target}`, {
        ...asAdmin,
        ifMatch: 0,
        body: { rules },
      });
      expect(response.status, await response.clone().text()).toBe(200);
    }
  }
  const scopePath = `${PERMISSION}/scopes/${reader.id}/TenantBase`;
  let scopeRevision = 0;
  async function scopeTo(orgIds: readonly string[]) {
    const response = await api.request('PUT', scopePath, {
      ...asAdmin,
      ifMatch: scopeRevision,
      body: { kind: 'org_range', orgRanges: orgIds.map((orgId) => ({ orgId, includeDescendants: true })) },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    scopeRevision = ((await response.json()) as { revision: number }).revision;
  }
  const restoreScope = () => scopeTo([tenantId]);
  await restoreScope();
  const { p, from, contracts } = reports;
  return {
    db,
    tenantId,
    p,
    from,
    contracts,
    reader,
    request,
    grantView,
    revokeView,
    contractNumber,
    exportButton,
    scopeTo,
    restoreScope,
  };
}

let w: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  w = await fixture();
}, 600_000);

function logs(tenantId = w.tenantId) {
  return withTenant(w.db, tenantId, (tx) =>
    tx
      .select()
      .from(auditOperationLogs)
      .where(and(eq(auditOperationLogs.tenantId, tenantId), eq(auditOperationLogs.behavior, 'export'))),
  );
}

const pathOf = (path: string, query = '') => `${BASE}${path}/export?${query}`;
const rosterPath = (query = '') => pathOf('/hr-analysis/roster', query);
const fixedReportPath = (query = '') => pathOf('/hr-analysis/reports/1.01', query);
const ledgerPath = (query = '') => pathOf('/hr-analysis/reports/1.06', query);
const qualityPath = () => pathOf('/analytics/hr-structure/reports/quality', 'mode=data');

async function expectAudit(
  response: Response,
  before: Awaited<ReturnType<typeof logs>>,
  object: string,
  code: string,
  name: string,
) {
  const after = await logs();
  expect(after, `${code}：每次成功导出必须新增一条操作日志`).toHaveLength(before.length + 1);
  const oldIds = new Set(before.map((row) => row.id));
  const log = after.find((row) => !oldIds.has(row.id))!;
  expect(log).toMatchObject({
    tenantId: w.tenantId,
    actorUserId: w.reader.id,
    behavior: 'export',
    objectType: object,
    objectId: code,
    summary: `导出${name}`,
    totalCount: 1,
    successCount: 1,
    failureCount: 0,
    result: 'succeeded',
    attachment: null,
    errorReport: null,
    items: null,
    commandId: null,
    scopeEmployeeId: null,
    scopeOrgId: null,
    traceId: response.headers.get('x-trace-id'),
    occurredAt: new Date(`${AS_OF}T01:00:00Z`),
  });
  return log;
}

async function download(url: string, object: string, code: string, name: string) {
  const before = await logs();
  const file = await w.request(url);
  expect(file.status, `${code} 导出`).toBe(200);
  expect(file.headers.get('content-type')).toBe(object === ROSTER ? CSV_TYPE : XLSX_TYPE);
  expect(file.headers.get('content-disposition')).toMatch(/^attachment;/);
  const log = await expectAudit(file, before, object, code, name);
  return { file, log };
}

async function expectRejected(url: string, status: number, code: string, tenant = w.tenantId) {
  const before = await logs(tenant);
  const rejected = await w.request(url, tenant);
  expect(rejected.status, url).toBe(status);
  expect(rejected.headers.get('content-disposition')).toBeNull();
  expect(await errorCode(rejected)).toBe(code);
  expect(await logs(tenant)).toHaveLength(before.length);
}

it.each(REPORTS)(
  'AC-HA-F606-01 %s 成功一条审计，撤查看权后无附件、无成功审计，恢复后文件一致',
  async (code, name, object, path, query?: string) => {
    const url = pathOf(path, query);
    const first = await download(url, object, code, name);
    const bytes = Buffer.from(await first.file.arrayBuffer());
    if (object === ROSTER) {
      const [header, ...rows] = parseCsv(stripBom(bytes.toString('utf8')));
      expect(header).toContain('工号');
      expect(rows.length).toBeGreaterThan(0);
    } else {
      expect(readXlsx(bytes).cells.size).toBeGreaterThan(0);
    }

    await w.revokeView(object);
    try {
      await expectRejected(url, 403, 'FORBIDDEN');
    } finally {
      await w.grantView(object);
    }
    const restored = await download(url, object, code, name);
    expect(Buffer.from(await restored.file.arrayBuffer()), `${code} 恢复查看权后的文件`).toEqual(bytes);
  },
);

async function ledger(url: string) {
  const { file, log } = await download(url, ROSTER, '1.06', '合同（协议）台账');
  return { csv: parseCsv(stripBom(await file.text())), log };
}

it('AC-HA-F606-02 同一用户撤合同字段权、缩管理范围，导出和日志按当前权限裁剪，复权后恢复', async () => {
  const { old, base } = w.p;
  const url = ledgerPath(`asOf=${AS_OF}`);
  const { csv: full } = await ledger(url);
  const [fullHeaders, ...fullRows] = full;
  expect(fullHeaders).toContain('合同编号');
  const codeIndex = fullHeaders!.indexOf('工号');
  const numberIndex = fullHeaders!.indexOf('合同编号');
  const number = fullRows.find((row) => row[codeIndex] === base.code)?.[numberIndex];
  expect(number).toBeTruthy();
  const outsideName = fullRows.find((row) => row[codeIndex] === old.code)?.[fullHeaders!.indexOf('姓名')];
  expect(outsideName).toBeTruthy();

  const byNumber = `${url}&number=${encodeURIComponent(number!)}`;
  const authorizedFilter = await ledger(byNumber);
  expect(authorizedFilter.csv.slice(1).map((row) => row[codeIndex])).toEqual([base.code]);

  await w.contractNumber(false);
  try {
    const { csv: hidden } = await ledger(url);
    expect(hidden[0], '撤合同编号查看权后整列必须缺席').not.toContain('合同编号');
    expect(hidden).toEqual(full.map((row) => row.filter((_, index) => index !== numberIndex)));
    await expectRejected(byNumber, 403, 'FORBIDDEN');

    await w.scopeTo([w.from.id]);
    const { csv: scoped, log } = await ledger(url);
    const [headers, ...rows] = scoped;
    expect(headers).toEqual(hidden[0]);
    expect(rows.flat()).not.toContain(number);
    expect(
      rows.map((row) => row[headers!.indexOf('工号')]),
      '缩管理范围后只能导出范围内人员',
    ).toEqual([base.code]);
    for (const value of ['合同编号', number!, base.id, base.code, old.id, old.code, outsideName!, w.contracts.old.id]) {
      expect(JSON.stringify(log)).not.toContain(value);
    }

    const outsideOnly = await ledger(`${url}&name=${encodeURIComponent(outsideName!)}`);
    expect(outsideOnly.csv).toEqual([headers]);
    expect(JSON.stringify(outsideOnly.log)).not.toContain(outsideName);
  } finally {
    await w.contractNumber(true);
    await w.restoreScope();
  }
  expect((await ledger(url)).csv).toEqual(full);
  expect((await ledger(byNumber)).csv).toEqual(authorizedFilter.csv);
});

it('AC-HA-F606-03 撤导出按钮仍可看列表，原请求被拒且无日志，复权后下载恢复，空范围重复下载独立留痕', async () => {
  const query = `asOf=${AS_OF}`;
  const url = rosterPath(query);
  const roster = () => download(url, ROSTER, 'roster', '员工花名册');
  const fullFile = await (await roster()).file.text();
  expect(parseCsv(stripBom(fullFile)).length).toBeGreaterThan(1);
  const ledgerUrl = ledgerPath(query);
  const { csv: fullLedger } = await ledger(ledgerUrl);
  expect(fullLedger.length).toBeGreaterThan(1);
  await w.exportButton(false);
  try {
    expect((await w.request(`${BASE}/hr-analysis/roster?${query}`)).status).toBe(200);
    await expectRejected(url, 403, 'FORBIDDEN');
    await expectRejected(ledgerUrl, 403, 'FORBIDDEN');
  } finally {
    await w.exportButton(true);
  }
  expect(await (await roster()).file.text()).toBe(fullFile);
  expect((await ledger(ledgerUrl)).csv).toEqual(fullLedger);

  await w.scopeTo([]);
  try {
    for (let i = 0; i < 2; i++) {
      const file = await (await roster()).file.text();
      expect(parseCsv(stripBom(file))).toEqual(parseCsv(stripBom(fullFile)).slice(0, 1));
    }
  } finally {
    await w.restoreScope();
  }
  await expectRejected(rosterPath('asOf=invalid'), 400, 'VALIDATION_FAILED');
});

it('AC-HA-F606-04 操作日志写入失败时，CSV 和 XLSX 均经统一错误出口返回且无附件', async () => {
  const before = await logs();
  // 该测试文件使用独立数据库。约束只拒绝本用例期间的新导出日志。
  await w.db.execute(sql`ALTER TABLE audit_operation_logs ADD CONSTRAINT test_f606_audit_rejection
    CHECK (behavior <> 'export') NOT VALID`);
  try {
    for (const url of [rosterPath(), fixedReportPath(), qualityPath()]) {
      const response = await w.request(url);
      expect(response.status, `${url}：审计写入失败必须拒绝交付文件`).toBe(500);
      expect(response.headers.get('content-disposition')).toBeNull();
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(await response.json()).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
    }
    expect(await logs()).toHaveLength(before.length);
  } finally {
    await w.db.execute(sql`ALTER TABLE audit_operation_logs DROP CONSTRAINT test_f606_audit_rejection`);
  }
});

it('AC-HA-F606-05 同一导出请求切到非成员租户，拒绝交付且两边都无成功审计', async () => {
  const { tenant } = await seedTenantWithMember(w.db, 'f606-foreign');
  const url = ledgerPath(`asOf=${AS_OF}`);
  const { csv } = await ledger(url);
  expect(csv.length).toBeGreaterThan(1);
  const before = await logs();
  await expectRejected(url, 403, 'TENANT_NOT_MEMBER', tenant.id);
  expect(await logs()).toHaveLength(before.length);
  expect((await ledger(url)).csv).toEqual(csv);
});
