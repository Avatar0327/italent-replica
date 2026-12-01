import { and, auditOperationLogs, eq, sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { beforeAll, expect, it } from 'vitest';
import { allow, AS_OF, CONTRACT_OBJECT, deny, RANGE, reportsWorld, type ReportsWorld } from './AC-HA-F465a-support.js';
import { XLSX_TYPE } from './AC-HA-F482-support.js';
import { parseCsv, stripBom } from './AC-HA-roster-support.js';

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

let w: ReportsWorld;
beforeAll(async () => {
  w = await reportsWorld(database().db);
}, 600_000);

function logs() {
  return withTenant(w.db, w.tenantId, (tx) =>
    tx
      .select()
      .from(auditOperationLogs)
      .where(and(eq(auditOperationLogs.tenantId, w.tenantId), eq(auditOperationLogs.behavior, 'export'))),
  );
}

const pathOf = (path: string, query = '') => `${BASE}${path}/export?${query}`;
const rosterPath = (query = '') => pathOf('/hr-analysis/roster', query);
const fixedReportPath = (query = '') => pathOf('/hr-analysis/reports/1.01', query);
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
    actorUserId: w.who.user,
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

it.each(REPORTS)(
  'AC-HA-F606-01 %s 成功一条审计，撤查看权后无附件、无成功审计',
  async (code, name, object, path, query?: string) => {
    const url = pathOf(path, query);
    const before = await logs();
    const file = await w.full(url);
    expect(file.status, `${code} 导出`).toBe(200);
    expect(file.headers.get('content-type')).toBe(object === ROSTER ? CSV_TYPE : XLSX_TYPE);
    expect(file.headers.get('content-disposition')).toMatch(/^attachment;/);
    await expectAudit(file, before, object, code, name);

    const denied = await w.restricted(deny(object))(url);
    expect(denied.status).toBe(403);
    expect(denied.headers.get('content-disposition')).toBeNull();
    expect(await logs()).toHaveLength(before.length + 1);
  },
);

it('AC-HA-F606-02 按当前授权裁剪人员和字段，日志没有列名、业务行或筛选值', async () => {
  const { old, base } = w.p;
  const url = pathOf('/hr-analysis/reports/1.06', `asOf=${AS_OF}`);
  const full = await w.full(url);
  expect(full.status).toBe(200);
  const [fullHeaders, ...fullRows] = parseCsv(stripBom(await full.text()));
  expect(fullHeaders).toContain('合同编号');
  const codeIndex = fullHeaders!.indexOf('工号');
  const numberIndex = fullHeaders!.indexOf('合同编号');
  const number = fullRows.find((row) => row[codeIndex] === old.code)?.[numberIndex];
  expect(number).toBeTruthy();
  const outside = fullRows.find((row) => row[codeIndex] === base.code);
  const outsideName = outside?.[fullHeaders!.indexOf('姓名')];
  expect(outsideName).toBeTruthy();

  const request = w.restricted(allow, { personIds: [old.id], hidden: { [CONTRACT_OBJECT]: ['number'] } });
  const before = await logs();
  const scoped = await request(url);
  expect(scoped.status).toBe(200);
  const [headers, ...rows] = parseCsv(stripBom(await scoped.text()));
  expect(headers).not.toContain('合同编号');
  expect(rows.flat()).not.toContain(number);
  expect(rows.map((row) => row[headers!.indexOf('工号')])).toEqual([old.code]);

  const log = await expectAudit(scoped, before, ROSTER, '1.06', '合同（协议）台账');
  for (const value of ['合同编号', number!, base.id, base.code, old.id, old.code, outsideName!, w.contracts.base.id]) {
    expect(JSON.stringify(log)).not.toContain(value);
  }

  const after = await logs();
  const outsideOnly = await request(`${url}&name=${encodeURIComponent(outsideName!)}`);
  expect(outsideOnly.status).toBe(200);
  expect(parseCsv(stripBom(await outsideOnly.text()))).toEqual([headers]);
  const outsideAudit = await expectAudit(outsideOnly, after, ROSTER, '1.06', '合同（协议）台账');
  expect(JSON.stringify(outsideAudit)).not.toContain(outsideName);

  const denied = await request(`${url}&number=${encodeURIComponent(number!)}`);
  expect(denied.status).toBe(403);
  expect(denied.headers.get('content-disposition')).toBeNull();
  expect(await logs()).toHaveLength(before.length + 2);
});

it('AC-HA-F606-03 花名册空范围仍可导出表头，重复下载各一条；无按钮权或参数错误时无成功审计', async () => {
  const empty = w.restricted(allow, { personIds: [] });
  const query = `asOf=${AS_OF}`;
  const before = await logs();
  for (let i = 0; i < 2; i++) {
    const prior = await logs();
    const file = await empty(rosterPath(query));
    expect(file.status).toBe(200);
    expect(parseCsv(stripBom(await file.text()))).toHaveLength(1);
    await expectAudit(file, prior, ROSTER, 'roster', '员工花名册');
  }
  const noButton = w.restricted((req) => req.action !== 'object.button');
  const denied = await noButton(rosterPath(query));
  expect(denied.status).toBe(403);
  expect(denied.headers.get('content-disposition')).toBeNull();
  const invalid = await w.full(rosterPath('asOf=invalid'));
  expect(invalid.status).toBe(400);
  expect(invalid.headers.get('content-disposition')).toBeNull();
  expect(await logs()).toHaveLength(before.length + 2);
});

it('AC-HA-F606-04 操作日志写入失败时，CSV 和 XLSX 均经统一错误出口返回且无附件', async () => {
  const before = await logs();
  // 该测试文件使用独立数据库。约束只拒绝本用例期间的新导出日志。
  await w.db.execute(sql`ALTER TABLE audit_operation_logs ADD CONSTRAINT test_f606_audit_rejection
    CHECK (behavior <> 'export') NOT VALID`);
  try {
    for (const url of [rosterPath(), fixedReportPath(), qualityPath()]) {
      const response = await w.full(url);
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
