import { bootstrapTenantAdmin } from '@italent/api';
import { sql, withTenant } from '@italent/db';
import { HR_STRUCTURE_OBJECT, HR_STRUCTURE_REPORT_OBJECT, MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { STRUCTURE_BASE, structureWorld, TODAY, type Report, type StructureWorld } from './AC-HA-13a-support.js';
import { downloadXlsx, expectModesEqual } from './AC-HA-F482-support.js';
import { parseCsv } from './AC-HA-roster-support.js';
import { addMember, BASE, createProfile, grant, makeGrantable, setObjectPermission } from './AC-PRM-support.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { formulaCells } from './support/xlsx-read.js';

const database = useTestDb();
const sourceObject = MODULE_OBJECTS.employmentRecord.code;
const date = '2026-10-01';
const asOf = `asOf=${date}`;
const reportPath = `${STRUCTURE_BASE}/reports/position`;
const downloadPath = `${reportPath}/export`;
const sourceFields = ['employmentType', 'employmentSource'];
const sourceText = '=合成,"来源"';
const click = (query = asOf) => `${downloadPath}?${query}`;

async function setupPermission(w: StructureWorld, visibleOrgId: string) {
  const { db } = w;
  const adminRecord = await bootstrapTenantAdmin(db, { tenantId: w.tenantId, userId: w.who.user }, cmd());
  const api = tenantApi(db, { authorize: undefined, clock: () => new Date(`${TODAY}T01:00:00Z`) });
  const permission = { db, tenant: w.session.tenant, admin: w.session.user, api, adminRecord, asAdmin: w.who };
  const user = await addMember(permission, 'f605-reader');
  const boardUser = await addMember(permission, 'f605-board-reader');
  const profile = await createProfile(permission, 'f605-position-reader');
  const boardProfile = await createProfile(permission, 'f605-board-reader');
  await makeGrantable(permission, [profile.id, boardProfile.id]);
  expect((await grant(permission, user.id, profile.id)).status).toBe(201);
  expect((await grant(permission, boardUser.id, boardProfile.id)).status).toBe(201);

  const setFields = async (object: string, fields: readonly string[]) => {
    const response = await setObjectPermission(
      permission,
      object === HR_STRUCTURE_OBJECT ? boardProfile : profile,
      {
        dataOperations: { create: false, update: false, delete: false },
        fields: fields.map((fieldCode) => ({ fieldCode, view: true, edit: false })),
        buttons: [],
      },
      object,
    );
    expect(response.status, await response.clone().text()).toBe(200);
  };
  await setFields(HR_STRUCTURE_OBJECT, []);
  await setFields(HR_STRUCTURE_REPORT_OBJECT, []);
  await setFields(sourceObject, [...sourceFields, 'place', 'placeRegionCode']);

  const revisions = new Map<string, number>();
  async function saveScope(path: string, body: unknown, key = path) {
    const response = await api.request('PUT', `${BASE}${path}`, {
      ...w.who,
      ifMatch: revisions.get(key) ?? 0,
      body,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const { revision } = (await response.json()) as { revision: number };
    revisions.set(key, revision);
  }
  const setListPolicy = (object: string, management: boolean) =>
    saveScope(`/scope-policies/TenantBase/${object}/page/${object}.list`, {
      rules: management ? [{ dimension: 'management' }] : [],
    });
  const setListSeeAll = (object: string, seeAll: boolean) =>
    saveScope(
      `/profiles/${profile.id}/data-scopes/TenantBase`,
      { targetKind: 'page', targetCode: `${object}.list`, seeAll },
      object,
    );

  // 收回某一个列表的看全部时，只有该列表回落到此用户已配置的组织范围。
  await saveScope(`/scopes/${user.id}/TenantBase`, {
    kind: 'org_range',
    orgRanges: [{ orgId: visibleOrgId, includeDescendants: false }],
  });
  for (const object of [HR_STRUCTURE_REPORT_OBJECT, sourceObject]) {
    await setListPolicy(object, true);
    await setListSeeAll(object, true);
  }

  return { api, user, boardUser, setFields, setListPolicy, setListSeeAll };
}

async function setup() {
  const { db } = database();
  const w = await structureWorld(db, 'f605-position');
  const visible = await w.org('@范围内,"组织"');
  const outside = await w.org('范围外组织');
  const child = await w.org('范围内下级', visible);
  const a = await w.category('同名类别');
  const b = await w.category('稍后同名类别');
  const zero = await w.category('无样本类别');
  const retired = await w.category('停用类别');
  const hidden = await w.category('范围外停用类别');
  const removed = await w.category('软删类别');
  const future = await w.category('未来类别');
  const expired = await w.category('过期类别');
  const hire = (name: string, department: { id: string }, fields: Record<string, unknown>) =>
    w.hire(name, { date: '2026-03-01', department, fields });
  const employee = await hire('合成员工甲', visible, { employmentType: a.id, employmentSource: sourceText });
  await hire('合成员工乙', visible, { employmentType: b.id, employmentSource: '未填' });
  await hire('合成员工丙', child, { employmentType: retired.id });
  await hire('合成员工丁', visible, { employmentType: removed.id, employmentSource: '+合成来源' });
  await hire('合成员工戊', outside, { employmentType: hidden.id, employmentSource: '范围外来源' });
  await hire('合成员工己', visible, {});
  await w.editCategory(retired, 'disable');
  await w.editCategory(hidden, 'disable');
  // 测试历史脏数据与软删引用，类别关系仍走原表外键，日期边界在查询日而非系统日判断。
  await withTenant(db, w.tenantId, async (tx) => {
    await tx.execute(sql`UPDATE employment_types SET name='同名类别' WHERE tenant_id=${w.tenantId} AND id=${b.id}`);
    await tx.execute(sql`UPDATE employment_types SET deleted_at=now()
      WHERE tenant_id=${w.tenantId} AND id=${removed.id}`);
    await tx.execute(sql`UPDATE employment_types SET effective_date='2026-10-02'
      WHERE tenant_id=${w.tenantId} AND id=${future.id}`);
    await tx.execute(sql`UPDATE employment_types SET expiry_date='2026-09-30'
      WHERE tenant_id=${w.tenantId} AND id=${expired.id}`);
    await tx.execute(sql`UPDATE employment_types SET effective_date=${date}, expiry_date=${date}
      WHERE tenant_id=${w.tenantId} AND id=${zero.id}`);
  });

  const rights = await setupPermission(w, visible.id);
  return { w, ...rights, employee, visible, outside, a, b, zero, retired, hidden, removed, future, expired };
}

type Fixture = Awaited<ReturnType<typeof setup>>;
let x: Fixture;
beforeAll(async () => {
  x = await setup();
}, 300_000);

const read = (path: string, headers?: Record<string, string>) =>
  x.api.request('GET', path, { user: x.user.id, tenant: x.w.tenantId, headers });

async function page(query = asOf) {
  const response = await read(`${reportPath}?${query}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as Report;
}

async function csv(response: Response) {
  expect(response.status, response.ok ? undefined : await response.clone().text()).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
  expect(response.headers.get('content-disposition')).toBe(`attachment; filename="hr-structure-position-${date}.csv"`);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const bytes = new Uint8Array(await response.arrayBuffer());
  expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  const text = new TextDecoder().decode(bytes);
  expect(text).toMatch(/\r\n$/);
  expect(text.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/);
  return parseCsv(text);
}

function logs() {
  return x.w.sqlRows(sql`SELECT * FROM audit_operation_logs
    WHERE tenant_id=${x.w.tenantId} AND object_type=${HR_STRUCTURE_REPORT_OBJECT} AND object_id='position'
      AND behavior='export' ORDER BY id`);
}

async function rejects(response: Response, status: number, code: string, details?: Record<string, unknown>) {
  expect(response.status).toBe(status);
  expect(response.headers.get('content-disposition')).toBeNull();
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(await response.json()).toMatchObject({ error: { code, ...(details ? { details } : {}) } });
}

const keys = (p: Report, prefix: string) => p.columns.filter(({ key }) => key.startsWith(prefix));

function expectCsvProjection(report: Report, file: string[][]) {
  const labelAliases: Record<string, string> = {
    [`source:${sourceText}`]: `'${sourceText}`,
    'source:+合成来源': "'+合成来源",
  };
  const labels = report.columns.map(({ key, label }) => labelAliases[key] ?? label);
  for (const name of ['同名类别', '未填']) {
    const duplicates = labels.flatMap((label, index) => (label === name ? [index] : []));
    duplicates.slice(1).forEach((index, rank) => {
      labels[index] = `${name}（${rank + 2}）`;
    });
  }
  const values = (cells: Report['summary']['cells']) => report.columns.map(({ key }) => String(cells[key] ?? ''));
  expect(file).toEqual([
    ['一级组织', ...labels],
    ...report.rows.map((row) => [
      row.organizationId === x.visible.id ? `'${row.organizationName}` : row.organizationName,
      ...values(row.cells),
    ]),
    ['合计', ...values(report.summary.cells)],
  ]);
}

async function readPosition() {
  const report = await page();
  const file = await csv(await read(click()));
  expectCsvProjection(report, file);
  return { report, file };
}

function expectFullPosition({ report, file }: Awaited<ReturnType<typeof readPosition>>) {
  expect(report.rows.map(({ organizationId }) => organizationId).sort()).toEqual([x.visible.id, x.outside.id].sort());
  const inside = report.rows.find(({ organizationId }) => organizationId === x.visible.id)!;
  expect(inside.cells).toMatchObject({ total: 5, [`source:${sourceText}`]: 1, [`category:${x.a.id}`]: 1 });
  const outside = report.rows.find(({ organizationId }) => organizationId === x.outside.id)!;
  expect(outside.cells).toMatchObject({ total: 1, 'source:范围外来源': 1, [`category:${x.hidden.id}`]: 1 });
  expect(report.summary.cells).toMatchObject({ total: 6, 'source:': 2, 'source:范围外来源': 1 });
  expect(file[0]).toEqual(expect.arrayContaining([`'${sourceText}`, '同名类别', '范围外来源', '范围外停用类别']));
}

describe('AC-HA-F605-08 B53 任职结构报表与 CSV', () => {
  it('类别按 ID 保留重名、有权可见的历史引用和当日有效零样本项', async () => {
    const report = await page();
    const categories = keys(report, 'category:');
    const header = (id: { id: string }, label: string) => ({ key: `category:${id.id}`, label });
    expect(categories.filter(({ label }) => label === '同名类别')).toEqual(
      [header(x.a, '同名类别'), header(x.b, '同名类别')].sort((a, b) => a.key.localeCompare(b.key)),
    );
    const presets = await x.w.sqlRows<{ id: string }>(sql`SELECT id FROM employment_types
      WHERE tenant_id=${x.w.tenantId} AND preset_key IS NOT NULL ORDER BY display_order, id`);
    const active = [
      ...[x.a, x.b, x.zero].map(({ id }) => `category:${id}`).sort(),
      ...presets.map(({ id }) => `category:${id}`),
    ];
    const historical = [x.retired, x.removed, x.hidden].map(({ id }) => `category:${id}`).sort();
    expect(categories.map(({ key }) => key)).toEqual([...active, ...historical, 'category:']);
    expect(report.summary.cells).toMatchObject({
      [`category:${x.a.id}`]: 1,
      [`category:${x.b.id}`]: 1,
      [`category:${x.zero.id}`]: 0,
      [`category:${x.retired.id}`]: 1,
      [`category:${x.removed.id}`]: 1,
      'category:': 1,
    });
    expect(categories).toContainEqual(header(x.removed, '软删类别'));
    for (const { id } of presets) expect(report.summary.cells[`category:${id}`]).toBe(0);
  });

  it('报表范围缩小后原样重放，范围外组织从 JSON 和 CSV 消失，恢复后回到原结果', async () => {
    const before = await readPosition();
    expectFullPosition(before);
    await x.setListSeeAll(HR_STRUCTURE_REPORT_OBJECT, false);
    try {
      const { report, file } = await readPosition();
      expect(
        report.rows.map(({ organizationId }) => organizationId),
        '缩小报表范围后仅保留授权组织',
      ).toEqual([x.visible.id]);
      expect(report.summary.cells).toMatchObject({
        total: 4,
        [`source:${sourceText}`]: 1,
        [`category:${x.a.id}`]: 1,
        'source:未填': 1,
        'source:': 1,
      });
      expect(file.map(([label]) => label)).toEqual(['一级组织', `'@范围内,"组织"`, '合计']);
      expect(file[0]).not.toContain('范围外来源');
      expect(file[0]).not.toContain('范围外停用类别');
    } finally {
      await x.setListSeeAll(HR_STRUCTURE_REPORT_OBJECT, true);
    }
    expect(await readPosition()).toEqual(before);
  });

  it('仅缩小任职源范围时原样重放仍有报表行，来源与类别分项裁剪，恢复后回到原结果', async () => {
    const before = await readPosition();
    expectFullPosition(before);
    await x.setListSeeAll(sourceObject, false);
    try {
      const { report, file } = await readPosition();
      expect(report.rows.map(({ organizationId }) => organizationId)).toEqual(
        before.report.rows.map(({ organizationId }) => organizationId),
      );
      expect(report.summary.cells).toMatchObject({
        total: 6,
        [`source:${sourceText}`]: 1,
        [`category:${x.a.id}`]: 1,
        'source:': 1,
      });
      const outside = report.rows.find(({ organizationId }) => organizationId === x.outside.id)!;
      expect(outside.cells).toMatchObject({ total: 1, 'source:': 0, 'category:': 0 });
      expect(keys(report, 'source:')).not.toContainEqual({ key: 'source:范围外来源', label: '范围外来源' });
      expect(keys(report, 'category:').map(({ key }) => key)).not.toContain(`category:${x.hidden.id}`);
      expect(file[0]).not.toContain('范围外来源');
      expect(file[0]).not.toContain('范围外停用类别');

      await x.setListPolicy(sourceObject, false);
      const emptySource = await readPosition();
      expect(keys(emptySource.report, 'category:')).toEqual([]);
      expect(keys(emptySource.report, 'source:')).toEqual([]);
      expect(emptySource.report.summary.cells.total).toBe(6);
      expect(emptySource.file[0]).not.toContain('同名类别');
    } finally {
      await x.setListPolicy(sourceObject, true);
      await x.setListSeeAll(sourceObject, true);
    }
    expect(await readPosition()).toEqual(before);
  });

  it('部门筛选下 CSV 与报表同列同值并中和公式', async () => {
    const query = `${asOf}&departmentId=${x.visible.id}&departmentIncludeChildren=false&employType=internal`;
    const report = await page(query);
    expect(report.rows.map(({ organizationId }) => organizationId)).toEqual([x.visible.id]);
    expect(report.summary.cells).toMatchObject({ total: 4, 'source:未填': 1, 'source:': 1 });
    const file = await csv(await read(click(query)));
    expectCsvProjection(report, file);
    expect(file[0]).toContain(`'${sourceText}`);
    expect(file[0]).toContain("'+合成来源");
    expect(file[1]?.[0]).toBe(`'@范围内,"组织"`);
  });

  it('同租户仅授人员结构看板查看权可读取看板，报表和 CSV 均通用拒绝', async () => {
    const asBoardReader = { user: x.boardUser.id, tenant: x.w.tenantId };
    const board = await x.api.request('GET', `${STRUCTURE_BASE}?${asOf}`, asBoardReader);
    expect(board.status, await board.clone().text()).toBe(200);
    const before = await logs();
    for (const path of [`${reportPath}?${asOf}`, click()]) {
      const response = await x.api.request('GET', path, asBoardReader);
      await rejects(response.clone(), 403, 'FORBIDDEN');
      expect(await response.json()).toEqual({ error: { code: 'FORBIDDEN', message: '无权执行该操作' } });
    }
    expect(await logs()).toEqual(before);
  });

  it('同一会话撤来源字段、再撤类别字段，当前范围与相邻省份／旧文本权不能保住动态列', async () => {
    const before = await readPosition();
    expectFullPosition(before);
    try {
      await x.setFields(sourceObject, ['employmentType', 'place', 'placeRegionCode']);
      const withoutSource = await page();
      expect(keys(withoutSource, 'source:')).toEqual([]);
      expect(withoutSource.summary.cells).not.toHaveProperty(`source:${sourceText}`);
      expect(keys(withoutSource, 'category:')).not.toEqual([]);
      const csvWithoutSource = await csv(await read(click()));
      expect(csvWithoutSource[0]).not.toContain(`'${sourceText}`);
      expect(csvWithoutSource[0]).toContain('无样本类别');
      await x.setFields(sourceObject, ['place', 'placeRegionCode']);
      const withoutCategory = await page();
      expect(keys(withoutCategory, 'category:')).toEqual([]);
      expect(withoutCategory.summary.cells.total).toBe(before.report.summary.cells.total);
      expect((await csv(await read(click())))[0]).toEqual([
        '一级组织',
        ...withoutCategory.columns.map(({ label }) => label),
      ]);
    } finally {
      await x.setFields(sourceObject, [...sourceFields, 'place', 'placeRegionCode']);
    }
    expect(await readPosition()).toEqual(before);
  });

  it('省份、重复键、分页、mode 均无 CSV，也不能把省份注入任职报表查询', async () => {
    const before = await logs();
    for (const query of ['placeRegionCode=440000', 'nativeRegionCode=110000', 'groupBy=place', 'province=440000']) {
      await rejects(await read(`${reportPath}?${asOf}&${query}`), 400, 'VALIDATION_FAILED');
      await rejects(await read(click(`${asOf}&${query}`)), 400, 'VALIDATION_FAILED');
    }
    for (const query of ['mode=data', 'page=1', 'asOf=2026-10-01', 'departmentId=', 'employType=external']) {
      await rejects(await read(click(`${asOf}&${query}`)), 400, 'VALIDATION_FAILED');
    }
    await rejects(await read(`${STRUCTURE_BASE}/reports/unknown/export?${asOf}`), 404, 'NOT_FOUND');
    expect(await logs()).toEqual(before);
  });

  it('空表仅表头，每次成功记一条最小审计，审计被拒时无附件', async () => {
    const before = await logs();
    await x.setListSeeAll(HR_STRUCTURE_REPORT_OBJECT, false);
    try {
      await x.setListPolicy(HR_STRUCTURE_REPORT_OBJECT, false);
      expect(await csv(await read(click()))).toHaveLength(1);
    } finally {
      await x.setListPolicy(HR_STRUCTURE_REPORT_OBJECT, true);
      await x.setListSeeAll(HR_STRUCTURE_REPORT_OBJECT, true);
    }
    const first = await csv(await read(click(), { 'x-source-page': '/hr-structure' }));
    expect(await csv(await read(click()))).toEqual(first);
    const after = await logs();
    expect(after.length - before.length).toBe(3);
    const added = after.filter((row) => !before.some((old) => JSON.stringify(row) === JSON.stringify(old)));
    expect(added).toContainEqual(
      expect.objectContaining({ actor_user_id: x.user.id, object_id: 'position', source_page: '/hr-structure' }),
    );
    for (const row of added) {
      expect(row).toMatchObject({
        tenant_id: x.w.tenantId,
        behavior: 'export',
        object_type: HR_STRUCTURE_REPORT_OBJECT,
        success_count: 1,
        failure_count: 0,
        attachment: null,
        items: null,
        scope_org_id: null,
        scope_employee_id: null,
      });
      expect(JSON.stringify(row)).not.toContain(x.visible.id);
      expect(JSON.stringify(row)).not.toContain(sourceText);
    }
    await x.w.db.execute(sql`ALTER TABLE audit_operation_logs ADD CONSTRAINT test_f605_position_audit_rejection
      CHECK (behavior <> 'export' OR object_type <> 'TenantBase.HrStructureReport') NOT VALID`);
    try {
      await rejects(await read(click()), 500, 'INTERNAL_ERROR');
      expect(await logs()).toEqual(after);
    } finally {
      await x.w.db.execute(sql`ALTER TABLE audit_operation_logs DROP CONSTRAINT test_f605_position_audit_rejection`);
    }
  });

  it('quality 原中文文件名与仅数据／含公式模式仍可用', async () => {
    const download = (mode: string) =>
      downloadXlsx(read, `${STRUCTURE_BASE}/reports/quality/export?${asOf}&mode=${mode}`, '员工素质结构.xlsx');
    const data = (await download('data')).book;
    const formula = (await download('formula')).book;
    expectModesEqual(data, formula);
    expect(formulaCells(data)).toEqual([]);
    expect(formulaCells(formula)).toHaveLength(19);
  });

  it('报表授权输出 10,000 行（含合计）仍可下载', async () => {
    // 两个已有一级组织 + 9,997 个生成的一级组织 + 合计，正好 10,000 条。
    await appendOrganizations(9_997);
    const file = await csv(await read(click()));
    expect(file.length).toBe(10_001);
    expect(file.at(-1)?.[0]).toBe('合计');
  }, 300_000);

  it('报表授权输出 10,001 行（含合计）拒绝且不记成功日志', async () => {
    const before = await logs();
    await appendOrganizations(1);
    await rejects(await read(click()), 422, 'VALIDATION_FAILED', {
      reason: 'EXPORT_ROW_LIMIT',
      limit: 10_000,
      total: 10_001,
    });
    expect(await logs()).toEqual(before);
  }, 300_000);
});

// 使用有效入职的任职版本链作模板，保留每组 1 人，验证按物理报表行而非任职总人数判限。
async function appendOrganizations(count: number) {
  const tenant = x.w.tenantId;
  const template = x.employee.id;
  // 组织名次是人员名册的派生索引。B53 直接读组织版本及行政关系，批量造数无需计算名次。
  const ranks = [
    ['org_versions', 'personnel_org_ranks_mark'],
    ['org_hierarchy_links', 'personnel_org_link_ranks_mark'],
  ] as const;
  for (const [table, trigger] of ranks)
    await x.w.db.execute(sql`ALTER TABLE ${sql.identifier(table)} DISABLE TRIGGER ${sql.identifier(trigger)}`);
  try {
    await withTenant(x.w.db, tenant, async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      await tx.execute(sql`DISCARD PLANS`);
      await tx.execute(sql`CREATE TEMP TABLE f605_orgs ON COMMIT DROP AS SELECT
      gen_random_uuid() AS org_id, gen_random_uuid() AS org_version, gen_random_uuid() AS employee_id,
      gen_random_uuid() AS staff_id, gen_random_uuid() AS business_id, gen_random_uuid() AS payload_id
      FROM generate_series(1, ${count}::int)`);
      await tx.execute(sql`INSERT INTO org_objects(tenant_id,id) SELECT ${tenant}, org_id FROM f605_orgs`);
      await tx.execute(sql`INSERT INTO org_versions(tenant_id,id,org_id,version_no,start_date,code,name,full_name)
      SELECT ${tenant}, org_version, org_id, 1, '2026-01-01', 'F605-'||org_id,
        '合成组织-'||org_id, '合成组织-'||org_id FROM f605_orgs`);
      await tx.execute(sql`INSERT INTO org_hierarchy_links(tenant_id,version_id,dimension,parent_org_id)
      SELECT ${tenant}, org_version, 'admin', ${tenant} FROM f605_orgs`);
      await tx.execute(sql`INSERT INTO employment_employees(tenant_id,id,name,code)
      SELECT ${tenant}, employee_id, '合成员工', 'F605-'||employee_id FROM f605_orgs`);
      await tx.execute(sql`INSERT INTO employment_cycles SELECT (jsonb_populate_record(NULL::employment_cycles,
      to_jsonb(c)||jsonb_build_object('id',m.staff_id,'employee_id',m.employee_id))).*
      FROM employment_cycles c CROSS JOIN f605_orgs m WHERE c.tenant_id=${tenant} AND c.employee_id=${template}`);
      await tx.execute(sql`INSERT INTO employment_business_objects(tenant_id,id,employee_id)
      SELECT ${tenant}, business_id, employee_id FROM f605_orgs`);
      await tx.execute(sql`INSERT INTO employment_payload_versions
      SELECT (jsonb_populate_record(NULL::employment_payload_versions,to_jsonb(p)||jsonb_build_object(
        'id',m.payload_id,'employee_id',m.employee_id,'business_id',m.business_id,
        'department_id',m.org_id,'version_no',1,'previous_version_id',NULL))).*
      FROM (SELECT * FROM employment_payload_versions WHERE tenant_id=${tenant} AND employee_id=${template}
        ORDER BY version_no DESC LIMIT 1) p CROSS JOIN f605_orgs m`);
      await tx.execute(sql`INSERT INTO employment_records SELECT (jsonb_populate_record(NULL::employment_records,
      to_jsonb(r)||jsonb_build_object('id',m.business_id,'employee_id',m.employee_id,'department_id',m.org_id,
        'staff_id',m.staff_id,'payload_version_id',m.payload_id))).*
      FROM employment_records r CROSS JOIN f605_orgs m WHERE r.tenant_id=${tenant} AND r.employee_id=${template}`);
      await tx.execute(sql`INSERT INTO employment_timeline SELECT (jsonb_populate_record(NULL::employment_timeline,
      to_jsonb(t)||jsonb_build_object('record_id',m.business_id,'employee_id',m.employee_id,'staff_id',m.staff_id))).*
      FROM employment_timeline t CROSS JOIN f605_orgs m WHERE t.tenant_id=${tenant} AND t.employee_id=${template}`);
    });
  } finally {
    for (const [table, trigger] of ranks)
      await x.w.db.execute(sql`ALTER TABLE ${sql.identifier(table)} ENABLE TRIGGER ${sql.identifier(trigger)}`);
  }
}
